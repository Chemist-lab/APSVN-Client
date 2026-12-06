// APSVN фронтенд: тонкий шар над pywebview API (window.pywebview.api)
//
// Рішення за результатами розбору відмов:
// * звірка з сервером УВІМКНЕНА завжди — інакше чужі локи стають видимі лише
//   після ручного натискання, а художник дізнається про зайнятий файл аж
//   наприкінці коміту;
// * опитування — ланцюжком setTimeout, а не setInterval: повільна відповідь
//   більше не накопичує чергу запитів;
// * один запит одночасно (inflight) — опитування не стає в чергу за комітом;
// * лічильник gen: відповідь, що прийшла ПІСЛЯ перемикання проєкту, малюватися
//   не повинна — інакше під назвою одного проєкту видно файли іншого;
// * слово «повернути» в інтерфейсі не вживається взагалі. Було два різні
//   «повернути»: одне відкидало денну роботу, друге тягнуло стару версію з
//   історії. Тепер це «✖ Відкинути мої зміни» і «⟲ Відновити цю версію»,
//   і вони ніколи не видимі одночасно.

let st = null, selected = new Set(), drafts = {}, hist = null;
let gen = 0, inflight = null, inflightGen = -1, timer = null, view = "files";
let lastFilesSig = null;          // підпис останньо мальованого списку

/* --- іконки типів файлів ------------------------------------------------
   Не возимо картинки з собою: логотипи Blender і Unreal чужі, та й іконка з
   системи завжди відповідає тому, що в людини справді встановлено. Windows
   відповідає за ~15 мс на розширення, тож питаємо один раз і памʼятаємо —
   разом із відповіддю «нічого немає», щоб не смикати систему щоопитування. */
const ICONS = new Map();          // ".blend" -> data:URI | ""
let iconsPending = false;

function extOf(name, isDir) {
  if (isDir) return "<dir>";
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i).toLowerCase() : "";
}

// Іконка як елемент: картинка, якщо система її дала, інакше старий значок.
function iconEl(cls, name, isDir, fallback) {
  const ext = extOf(name, isDir);
  const uri = ICONS.get(ext);
  if (uri) {
    const img = document.createElement("img");
    img.className = cls + " img"; img.src = uri; img.alt = "";
    return img;
  }
  const d = document.createElement("div");
  d.className = cls;
  const g = GLYPH[[...String(fallback)][0]];
  if (g) d.append(ico(g)); else d.textContent = fallback;
  return d;
}

async function wantIcons(names, dirs) {
  const need = [];
  for (const n of names) {
    const e = extOf(n, false);
    if (e && !ICONS.has(e) && !need.includes(e)) need.push(e);
  }
  if (dirs && !ICONS.has("<dir>")) need.push("<dir>");
  if (!need.length || iconsPending) return;
  iconsPending = true;
  let got;
  try { got = await api().icons(need); }
  catch (e) { got = {}; }
  finally { iconsPending = false; }
  for (const e of need) ICONS.set(e, got[e] || "");   // "" = питали, немає
  if (Object.keys(got).length) {
    // рядки перемалюються самі: URI входить у їхній підпис
    if (view === "browse") { if (brDir) renderDir(brDir); }
    else renderFiles();
  }
}

const $ = id => document.getElementById(id);
const api = () => window.pywebview.api;

/* Пошук — одне правило в усіх вікнах: слова через пробіл, кожне має знайтися
   хоч десь, регістр не важить. Так само шукає finder.py (провідник, історія). */
function words(q) {
  return String(q || "").toLowerCase().replace(/\\/g, "/").split(/\s+/).filter(Boolean);
}
function hitAll(ws, hay) {
  const h = hay.map(x => String(x || "").toLowerCase());
  return ws.every(w => h.some(x => x.includes(w)));
}
function setQ(id, v) {
  const el = $(id);
  el.value = v;
  el.classList.toggle("on", !!v.trim());
}
// Esc у полі пошуку: спершу стерти пошук, другим — відпустити поле.
function searchBox(id, clear) {
  const el = $(id);
  el.addEventListener("input", () => el.classList.toggle("on", !!el.value.trim()));
  el.addEventListener("keydown", ev => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    if (el.value) { setQ(id, ""); clear(); } else el.blur();
  });
}
const clean = e => String(e && e.message ? e.message : e)
  .replace(/^[\w.]*Error:\s*/, "").trim();
const pid = () => (st && st.pid) || "";

// Повідомлення не зникає, поки на нього дивляться (курсор над ним), і
// закривається кліком. Час — від довжини: «Sent… файл знову лише для читання,
// займи його перед правками» за 9 с прочитати встигав не кожен (HIG,
// accessibility: менше елементів, що зникають самі).
function toast(t, ms) {
  if (!t) return;
  const e = $("toast"); e.textContent = t;
  e.classList.remove("hidden"); clearTimeout(e._t);
  const life = Math.max(ms || 5000, 3500 + String(t).length * 55);
  const hide = () => { if (!e.matches(":hover")) e.classList.add("hidden");
                       else e._t = setTimeout(hide, 1500); };
  e._t = setTimeout(hide, life);
}
$("toast").onclick = () => { clearTimeout($("toast")._t); $("toast").classList.add("hidden"); };
function busy(on, text) {
  $("busy-t").textContent = text || "Working…";
  $("busy").classList.toggle("hidden", !on);
  if (on) startProgress(); else stopProgress();
}

/* --- власне вікно запитання ---------------------------------------------
   Системне confirm() показує «127.0.0.1:16827 says» із випадковим портом
   щоразу — виглядає як збій програми. Своє вікно ще й уміє більше: окремі
   рядки замість купи \n, таблицю фактів і «більше не питати».

   Текст приймаємо СПИСКОМ рядків, а не одним рядком з переносами: так у
   коді немає жодного екранування, а у вікні — нормальні абзаци. */
function ask(o) {
  return new Promise(resolve => {
    const box = $("m-box");
    box.className = "mbox" + (o.danger ? " danger" : "");
    $("m-title").textContent = o.title || "";

    const t = $("m-text");
    t.innerHTML = "";
    for (const line of (o.lines || [])) {
      const d = document.createElement("div");
      d.className = "p" + (line.warn ? " warn-line" : "") +
                    (line.bad ? " bad-line" : "") + (line.mono ? " mono" : "");
      d.textContent = line.text != null ? line.text : line;
      t.append(d);
    }

    // Картинки поруч — щоб вибирати, БАЧАЧИ: «твоя» і «колеги» в конфлікті.
    // Порожнє місце лишається підписаним, а не зникає: «картинки немає» —
    // теж відповідь, і без неї друга половина здавалася б зламаною.
    const imgs = $("m-imgs");
    imgs.innerHTML = "";
    const pics = (o.images || []).filter(Boolean);
    imgs.classList.toggle("hidden", !pics.some(([, src]) => src));
    for (const [label, src] of pics) {
      const f = document.createElement("figure");
      if (src) {
        const im = document.createElement("img");
        im.src = src; im.alt = "";
        f.append(im);
      } else {
        const ph = document.createElement("div");
        ph.className = "ph"; ph.textContent = "no picture";
        f.append(ph);
      }
      const c = document.createElement("figcaption");
      c.textContent = label;
      f.append(c);
      imgs.append(f);
    }

    const inp = $("m-input");
    inp.value = (o.input && o.input.value) || "";
    inp.placeholder = (o.input && o.input.placeholder) || "";
    inp.classList.toggle("hidden", !o.input);
    if (o.facts && o.facts.length) {
      const f = document.createElement("div");
      f.className = "facts";
      for (const [k, v] of o.facts) {
        const r = document.createElement("div");
        r.className = "r";
        const a = document.createElement("span"); a.textContent = k;
        const b = document.createElement("b"); b.textContent = v;
        r.append(a, b); f.append(r);
      }
      // факти першими — коли вони і є суть («що саме ти видаляєш»), а
      // рядки нижче лише пояснюють наслідки
      if (o.factsFirst) t.prepend(f); else t.append(f);
    }

    const chkWrap = $("m-chk-wrap"), chk = $("m-chk");
    chk.checked = false;
    chkWrap.classList.toggle("hidden", !o.remember);
    $("m-chk-t").textContent = o.remember || "";

    const ok = $("m-ok"), alt = $("m-alt"), cancel = $("m-cancel");
    ok.textContent = o.ok || "OK";
    ok.className = "primary" + (o.danger ? " bad" : "");
    cancel.textContent = o.cancel || "Cancel";
    // Вікно-пояснення (відмова сервера) питати нема про що — лише «ясно».
    cancel.classList.toggle("hidden", !!o.noCancel);
    alt.textContent = o.alt || "";
    alt.classList.toggle("hidden", !o.alt);

    const back = document.activeElement;      // куди повернути фокус
    const done = res => {
      $("modal").classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
      if (back && back.isConnected && back.focus) back.focus();
      resolve(Object.assign({ ok: false, alt: false, remember: chk.checked,
                              text: inp.value.trim() }, res));
    };
    // Клавіатура. Раніше Enter підтверджував ЗАВЖДИ — навіть коли фокус
    // стояв на «Cancel», і навіть у незворотних «Take theirs» чи «Discard»:
    // дійти табом до «Cancel» і натиснути Enter означало виконати дію.
    //  * Enter на кнопці — натискає саме цю кнопку (так, як у системі);
    //  * Enter деінде — «ОК», але лише там, де дія не руйнівна: у небезпечному
    //    вікні кнопки за замовчуванням немає взагалі (HIG, alerts: щоб людина
    //    прочитала, а не відбила вікно звичним Enter);
    //  * Tab ходить лише всередині вікна, а не по сторінці під ним.
    const onKey = e => {
      if (e.key === "Escape") { e.preventDefault(); done({}); return; }
      if (e.key === "Tab") {
        const f = [...$("m-box").querySelectorAll("button, textarea, input")]
          .filter(x => x.offsetParent && !x.disabled);
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        const next = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1)
                                : (i < 0 || i === f.length - 1 ? 0 : i + 1);
        e.preventDefault(); f[next].focus();
        return;
      }
      if (e.key !== "Enter") return;
      const on = document.activeElement;
      // У полі коментаря Enter — новий рядок; відправити — Ctrl+Enter
      if (on === inp) {
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); done({ ok: true }); }
        return;
      }
      if (on && on.tagName === "BUTTON" && $("m-box").contains(on)) return;
      e.preventDefault();
      if (!o.danger) done({ ok: true });
    };
    ok.onclick = () => done({ ok: true });
    alt.onclick = () => done({ alt: true });
    cancel.onclick = () => done({});
    $("modal").onclick = e => { if (e.target === $("modal")) done({}); };
    document.addEventListener("keydown", onKey, true);

    $("modal").classList.remove("hidden");
    // у небезпечному вікні фокус — на безпечному виході
    (o.input ? inp : o.danger && !o.noCancel ? cancel : ok).focus();
  });
}

/* Відмова сервера за правилом студії (RuleError) — вікном, а не тостом.
   Це не збій: сервер пояснює, чий файл і до кого йти, і пояснення на кілька
   рядків за дев'ять секунд тосту не прочитати. Перший рядок тексту — це
   заголовок («These files are assigned to someone else»), рядки з відступом
   — шляхи й люди, решта — порада. */
function fail(e, ms) {
  // Історію на сервері відкотили — не тост, а пропозиція вилікувати копію
  if (e && e.name === "RolledBackError") {
    return ask({
      title: "The server’s history was rolled back",
      lines: [clean(e)],
      ok: "Repair this copy",
    }).then(a => { if (a.ok) repairRollback(); });
  }
  if (e && e.name === "RuleError") {
    const lines = clean(e).split("\n");
    const title = (lines.shift() || "The server did not allow this")
      .replace(/:\s*$/, "");
    return ask({
      title: title,
      lines: lines.filter(l => l.trim()).map(
        l => /^\s/.test(l) ? { text: l.trim(), mono: true } : l),
      ok: "OK", noCancel: true,
    });
  }
  toast(clean(e), ms || 9000);
}

function pref(name) {
  return !!(st && st.prefs && st.prefs[name]);
}

/* --- смуга поступу ----------------------------------------------------- */
// Показуємо рівно те, що svn справді повідомляє:
//  * качання однієї версії — точні відсотки (розмір відомий наперед);
//  * оновлення/завантаження/здача — «файл N з M»;
//  * фаза передачі даних — рух без відсотків, бо svn там мовчить, і будь-яке
//    число було б вигаданим.
let progTimer = null, sendStart = 0;

function mb(n) {
  if (n == null) return "";
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
  // від 10 МБ — цілі, як у списках файлів (fmtSize); нижче знак після
  // коми ще щось каже («1.2 MB/s»)
  if (n >= 10485760) return Math.round(n / 1048576) + " MB";
  if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
  if (n >= 1024) return Math.round(n / 1024) + " KB";
  return n + " B";
}

function startProgress() {
  clearInterval(progTimer);
  $("busy").classList.remove("measured");
  $("bar-wrap").classList.add("hidden");
  $("bar").classList.remove("indet");
  $("bar").style.width = "0";
  sendStart = 0;
  progTimer = setInterval(async () => {
    let e = null;
    try { e = await api().progress(); } catch (err) { return; }
    if (!e) return;
    $("bar-wrap").classList.remove("hidden");
    const bar = $("bar");
    $("busy").classList.toggle("measured", e.pct != null);
    if (e.pct != null) {
      bar.classList.remove("indet");
      bar.style.width = e.pct + "%";
    } else {
      bar.style.width = "";        // інакше вбудована ширина переб'є .indet
      bar.classList.add("indet");
    }
    // Час, що минув, — від початку передачі: лише він і лишається, коли svn
    // про саму передачу мовчить (не https, лічильників нема)
    if (e.phase === "send" || e.phase === "finalize") {
      if (!sendStart) sendStart = Date.now();
    } else {
      sendStart = 0;
    }
    const secs = sendStart ? Math.round((Date.now() - sendStart) / 1000) : 0;
    $("busy-t").textContent = progText(e);
    $("busy-sub").textContent = subText(e, secs);
  }, 400);
}

function stopProgress() {
  clearInterval(progTimer);
  progTimer = null;
  $("bar-wrap").classList.add("hidden");
}

/* Текст поступу — два рядки. Угорі те, на що дивляться: що відбувається,
   відсоток і скільки лишилось. Під смугою подробиці: обсяги, швидкість, час.
   Здача йде так: «Preparing» (svn перелічує файли) -> «Submitting» (передача;
   відсоток — за тим, як далеко svn пройшов по файлах, див.
   svn_client._io_counts) -> «Saving on the server». */
function progText(e) {
  if (e.phase === "receive")
    return withLeft("Downloading", e);
  if (e.kind === "upload") {
    if (e.phase === "send") return withLeft("Submitting", e);
    if (e.phase === "finalize") return "Saving on the server…";
    return e.done ? "Preparing — file " + e.done + (e.total ? " of " + e.total : "")
                  : "Preparing…";
  }
  if (e.phase === "finalize") return "Finishing up on the server…";
  const verb = {lock: "Locking", unlock: "Releasing"}[e.kind] || "Downloading";
  if (e.total) return verb + " — file " + e.done + " of " + e.total +
                       (e.pct != null ? " (" + e.pct + "%)" : "");
  return verb + " — " + e.done + (e.done === 1 ? " file" : " files");
}

// «Submitting — 63% · about 1 min left»; без відсотка й залишку — «Submitting…»
function withLeft(verb, e) {
  const head = verb + (e.pct != null ? " — " + e.pct + "%" : "");
  const left = e.eta == null ? "" : " · " + leftText(e.eta);
  return e.pct == null && !left ? verb + "…" : head + left;
}

// Залишок — словами й хвилинами. Секунди («1m 10s -> 1m 25s -> 58s») удають
// точність, якої в оцінки немає, і скачуть щосекунди.
function leftText(s) {
  if (s < 5) return "almost done";
  if (s < 55) return "about " + Math.ceil(s / 5) * 5 + "s left";
  const m = Math.round(s / 60);
  if (m < 60) return "about " + m + " min left";
  return "about " + Math.floor(m / 60) + " h" + (m % 60 ? " " + m % 60 + " min" : "") +
         " left";
}

function subText(e, secs) {
  if (e.phase === "receive")
    return [e.file,
            e.bytes == null ? "" : e.total_bytes ? ofSize(e.bytes, e.total_bytes) : mb(e.bytes),
            speedOf(e.rate)].filter(Boolean).join(" · ");
  if (e.kind === "upload" && e.phase === "send") {
    if (!e.measured)
      return (secs > 2 ? mmss(secs) + " so far — " : "") +
             "svn reports nothing while sending; the window is not stuck";
    if (e.basis === "network")
      // байти на трубі — це і є «надіслано»; сума файлів — лише верхня межа
      return [mb(e.bytes) + " sent" + (e.total_bytes ? " of up to " + mb(e.total_bytes) : ""),
              speedOf(e.sent_rate)].filter(Boolean).join(" · ");
    const done = e.total_bytes ? Math.min(e.bytes, e.total_bytes) : e.bytes;
    const parts = [e.total_bytes ? ofSize(done, e.total_bytes) : mb(done)];
    // Мережею змінений файл їде лише різницею, тож надіслано менше, ніж
    // пройдено, а швидкість мережі мала. Без пояснення це виглядає збоєм.
    if (e.sent != null && done >= 32 * 1048576 && e.sent < done * 0.8)
      parts.push(e.edited ? "only the changes are sent: " + mb(e.sent)
                          : mb(e.sent) + " sent, compressed");
    parts.push(speedOf(e.sent_rate));
    return parts.filter(Boolean).join(" · ");
  }
  if (e.kind === "upload" && e.phase === "finalize")
    return [e.sent ? mb(e.sent) + " sent" : "", mmss(Math.round(e.elapsed || 0))]
           .filter(Boolean).join(" · ");
  return e.file || "Please keep this window open";
}

// «4.2 of 6.7 GB» — одиниця один раз, коли однакова; інакше «512.0 MB of 6.7 GB»
function ofSize(a, b) {
  const x = mb(a), y = mb(b);
  const [num, unit] = x.split(" ");
  return (unit === y.split(" ")[1] ? num : x) + " of " + y;
}

// Швидкість — лише виміряна: качання версії (файл на диску) і байти на трубі
// до сервера. Похідна від читань svn сюди не йде — вона в 1-4 рази більша.
function speedOf(r) {
  return r > 65536 ? mb(r) + "/s" : "";
}

function mmss(s) {
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
}

/* --- стан ------------------------------------------------------------- */

let tidySeen = 0;                  // яке прибирання вже показали

function refresh() {
  // Перевикористовуємо запит, що вже летить, ЛИШЕ якщо він про той самий
  // проєкт. Інакше перемикання поверталo б обіцянку старого проєкту, вона
  // сама себе відкидала за gen — і екран до наступного опитування показував
  // би чужі файли під новою назвою.
  if (inflight && inflightGen === gen) return inflight;
  const mine = gen;
  const pr = _refresh(mine).finally(() => {
    if (inflightGen === mine) inflight = null;
  });
  inflight = pr;
  inflightGen = mine;
  return pr;
}

async function _refresh(mine) {
  let s;
  try {
    s = await api().state(true);              // завжди звіряємось із сервером
  } catch (e) {
    toast("Could not refresh: " + clean(e));
    return;
  }
  if (mine !== gen) return;                   // проєкт уже перемкнули
  st = s;
  // Фонове прибирання старих копій файлів: помітно лише тоді, коли воно
  // справді щось дало — дрібниці лишаються в журналі (apsvn.log).
  if (s.tidy && s.tidy.at > tidySeen) {
    tidySeen = s.tidy.at;
    if (s.tidy.freed >= 100 * 1024 * 1024)
      toast("Tidied up old copies of files — " + fmtSize(s.tidy.freed) + " freed", 6000);
  }
  // Інший проєкт — інший сервер, інші задачі, інші картинки: шляхи в двох
  // проєктах можуть збігатися, а файли за ними — ні. Одне правило тут
  // замість скидання в кожному місці, де проєкт може змінитися (вибір,
  // додавання, «прибрати зі списку»).
  if (s.pid !== srvPid) {
    srvPid = s.pid;
    srvInfo = null; tasksData = null; tasksSigLast = null;
    taskSel = null; taskDone = null;
    THUMBS.clear();
    renderTaskBadge();
    resetExplorer();
    loadLook(false);                            // тема — одразу, з пам'яті проєкту
    // пошук — свій у кожного проєкту
    taskQuery = ""; setQ("tasks-q", "");
    filesQuery = ""; filesShown = null; setQ("files-q", "");
    logQuery = ""; setQ("log-q", ""); $("log-count").textContent = "";
    if (s.configured) initServer();
  }

  if (!s.configured) {                        // майстер — лише коли проєктів 0
    showSetup(false);
    return;
  }
  $("setup").classList.add("hidden");
  $("main").classList.remove("hidden");
  renderProjects();

  $("h-rev").textContent = s.busy ? "Refreshing…"
    : "Your copy: commit " + (s.info ? s.info.revision : "?");
  $("h-wc").textContent = s.wc || "";
  // Саме ФАЙЛИ, а не різниця ревізій: після власної здачі svn підіймає
  // ревізію лише зданих шляхів, тож корінь копії лишається на старому числі й
  // людині писало «відстаєш на 1» відразу після того, як вона сама все здала.
  const inc = s.incoming_n || 0;
  $("h-behind").textContent = inc
    ? inc + (inc === 1 ? " file to get" : " files to get") +
      " — click “Get latest”" : "";
  $("h-behind").classList.toggle("hidden", !inc);
  // Тост про конфлікти живе 8 секунд, а групу «Needs your decision» можна
  // згорнути — тож людина могла відвернутись і не дізнатись нічого. Цей
  // рядок висить, доки конфлікт є.
  const nconf = ((s.files || []).filter(f => f.status === "conflicted")).length;
  labelEl($("h-conflict"), nconf
    ? "⚠ " + nconf + (nconf === 1 ? " file needs your decision"
                                       : " files need your decision") : "");
  $("h-conflict").classList.toggle("hidden", !nconf);
  $("b-update").classList.toggle("has-work", !!inc);
  $("u-hint").textContent = inc
    ? (inc === 1 ? "1 file is waiting for you" : inc + " files are waiting for you")
    : "Nothing new right now";
  $("c-keep").checked = pref("keep_locks");
  $("h-warn").textContent = s.warn || "";
  $("h-warn").classList.toggle("hidden", !s.warn);
  renderMoved(s);
  renderRolled(s);

  if (s.broken) { showBroken(s); return; }
  showView(view);
  // Опитування йде кожні 10 с, тож перемальовуємо список лише коли
  // дані справді змінилися — інакше рядки смикалися б просто під курсором,
  // а напівнабраний коментар чи відкрите меню губилися б.
  const sig = JSON.stringify([s.name, s.files || []]);
  if (sig !== lastFilesSig) {
    lastFilesSig = sig;
    renderFiles();
  } else {
    syncBar();
  }
  // Провідник показує проєкт станом на останню синхронізацію — отже, щойно
  // вона оновилась, оновлюється й поточна тека. Локально, без мережі, а
  // незмінені рядки лишаються тими самими вузлами.
  if (view === "browse") refreshDir();
}

// Сервер відповів «проєкт переїхав». Нову адресу пропонує САМ сервер, тож
// мовчки за нею йти не можна — показуємо її людині й чекаємо згоди.
function renderMoved(s) {
  const box = $("h-moved");
  if (!s.moved_to) { box.classList.add("hidden"); box._sig = null; return; }
  if (box._sig === s.moved_to) return;   // не перебудовуємо щодесять секунд
  box._sig = s.moved_to;
  box.innerHTML = "";
  const t = document.createElement("div");
  t.textContent = "The server says this project has moved to:";
  const u = document.createElement("div");
  u.className = "moved-url"; u.textContent = s.moved_to;
  const b = mini("Update the address", "", () => {
    ask({
      title: "Point this project at the new address?",
      lines: [s.moved_to, "Your files are not touched — only the address changes."],
      ok: "Update the address",
    }).then(a => {
      if (a.ok) act("relocate", [s.moved_to], "Updating the address…");
    });
  });
  box.append(t, u, b);
  box.classList.remove("hidden");
}

// Історію на сервері відкотили, а копія має новіші ревізії (svn E160006).
// Робота ціла — пояснюємо й пропонуємо лікування замість сирої помилки.
function renderRolled(s) {
  const box = $("h-rolled");
  if (!s.rolled_back) { box.classList.add("hidden"); box._on = false; return; }
  if (box._on) return;                   // не перебудовуємо щодесять секунд
  box._on = true;
  box.innerHTML = "";
  const t = document.createElement("div");
  t.textContent = "The server’s history was rolled back: this copy has commits " +
                  "the server no longer has. Your files are safe.";
  box.append(t, mini("Repair this copy", "", repairRollback));
  box.classList.remove("hidden");
}

async function repairRollback() {
  busy(true, "Checking what needs repairing…");
  let plan = null, failed = null;
  try { plan = await api().rollback_plan(); } catch (e) { failed = e; }
  busy(false);
  if (failed) return toast(clean(failed), 9000);
  if (!plan.full && !plan.nodes.length)
    return toast("This copy is in step with the server — nothing to repair.");
  const gone = plan.nodes.length - (plan.on_server || 0);
  const lines = [
    "The server’s history now ends at commit " + plan.head + ", but this copy " +
    "has files from commit " + plan.newest + " — those commits were rolled " +
    "back on the server.",
    "Nothing on your disk is overwritten. Every file stays exactly as it is; " +
    "whatever differs from the server shows in Changes — submit it again or " +
    "discard it.",
  ];
  if (plan.full)
    lines.push({ text: "The whole project has to be downloaded again — it can " +
                       "take a while. Your files stay where they are.", warn: true });
  else {
    if (plan.on_server)
      lines.push("APSVN downloads the server’s version of " +
                 (plan.on_server === 1 ? "1 item" : plan.on_server + " items") +
                 (plan.bytes ? " (" + fmtSize(plan.bytes) + ")" : "") + ".");
    if (gone > 0)
      lines.push(gone === 1
        ? "1 item is not on the server any more — it stays on your disk and " +
          "shows as new."
        : gone + " items are not on the server any more — they stay on your " +
          "disk and show as new.");
  }
  const facts = plan.full ? [] : plan.nodes.slice(0, 6).map(r => [
    r.split("/").pop(), r.includes("/") ? r.slice(0, r.lastIndexOf("/")) : ""]);
  if (!plan.full && plan.nodes.length > 6)
    facts.push(["…", "and " + (plan.nodes.length - 6) + " more"]);
  const a = await ask({ title: "Repair this copy?", lines: lines, facts: facts,
                        ok: "Repair" });
  if (!a.ok) return;
  act("do_repair_rollback", [],
      plan.full ? "Downloading the project again…" : "Repairing…",
      refreshEverything);
}

function renderProjects() {
  const sel = $("p-sel");
  const want = (st.projects || []).map(p => p.id + " " + p.name).join("|");
  if (sel._sig !== want) {                    // не перебудовуємо без потреби
    sel.innerHTML = "";
    for (const p of st.projects || []) {
      const o = document.createElement("option");
      o.value = p.id; o.textContent = p.name; o.title = p.wc || "";
      sel.append(o);
    }
    sel._sig = want;
  }
  sel.value = st.pid;
}

function showBroken(s) {
  for (const id of ["tab-files", "tab-history", "tab-browse", "tab-tasks",
                    "filehist"])
    $(id).classList.add("hidden");
  $("tab-broken").classList.remove("hidden");
  $("brk-title").textContent = s.broken;
  $("brk-path").textContent = s.wc || "";
}

// внутрішні режими -> кнопки вкладок. Історія ОДНОГО файлу лишає підсвіченими
// «Файли», бо вона відкривається саме звідти.
const TAB_OF = { files: "files", file: "files", log: "history",
                 browse: "browse", tasks: "tasks", local: "files" };

function showView(v) {
  view = v;
  $("tab-broken").classList.add("hidden");
  $("filehist").classList.toggle("hidden", v !== "file");
  $("localonly").classList.toggle("hidden", v !== "local");
  $("tab-files").classList.toggle("hidden", v !== "files");
  $("tab-history").classList.toggle("hidden", v !== "log");
  $("tab-browse").classList.toggle("hidden", v !== "browse");
  $("tab-tasks").classList.toggle("hidden", v !== "tasks");
  document.querySelectorAll(".tab").forEach(
    b => b.classList.toggle("on", b.dataset.tab === TAB_OF[v]));
}

/* --- список файлів ---------------------------------------------------- */

/* Іконки — з набору в index.html (#i-…), а не емодзі: ті система малює по-своєму
   на кожній платформі, кольорові й іншої ваги, ніж текст поруч. Підписи в коді
   лишаються з емодзі на початку — так їх видно й читати; перетворює labelEl. */
const GLYPH = { "⬇": "down", "⬆": "up", "⟳": "refresh", "↻": "refresh", "🔒": "lock",
  "🔓": "unlock", "📋": "task", "📂": "folder-open", "📁": "folder", "📄": "file",
  "🌐": "globe", "🗂": "folder-open", "↺": "undo", "↩": "undo", "↶": "undo",
  "→": "arrow", "▶": "play", "✔": "check", "✓": "check", "✖": "x", "👁": "eye",
  "🕘": "clock", "📦": "cube", "🔗": "link", "⚠": "alert", "🎬": "file", "🧩": "link" };

function ico(name) {
  const NS = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("class", "i"); s.setAttribute("aria-hidden", "true");
  const u = document.createElementNS(NS, "use");
  u.setAttribute("href", "#i-" + name);
  s.append(u);
  return s;
}

function labelEl(el, text) {
  text = String(text == null ? "" : text);
  const ch = [...text][0] || "";
  let name = GLYPH[ch];
  if (name && /^📋 Copy/.test(text)) name = "copy";   // 📋 — і задача, і «скопіювати»
  if (!name) { el.textContent = text; return el; }
  const rest = text.slice(ch.length).replace(/^\uFE0F/, "").trimStart();
  el.replaceChildren(ico(name), document.createTextNode(rest));
  return el;
}

function chip(text, cls) {
  const c = document.createElement("span");
  c.className = "chip " + (cls || ""); labelEl(c, text); return c;
}
function mini(text, cls, onclick) {
  const b = document.createElement("button");
  b.className = "mini " + (cls || ""); labelEl(b, text); b.onclick = onclick;
  return b;
}

// Шлях у рядку: тека сірим і стискається першою, ім'я — головне й ціле.
// Раніше весь шлях був одним рядком, і у вужчому вікні першим зникало саме ім'я.
function splitPath(el, path) {
  const s = String(path).replace(/\/$/, "");
  const cut = s.lastIndexOf("/");
  const pd = document.createElement("span"); pd.className = "pd";
  const pn = document.createElement("span"); pn.className = "pn";
  pd.textContent = cut >= 0 ? s.slice(0, cut + 1) : "";
  pn.textContent = cut >= 0 ? s.slice(cut + 1) : s;
  el.replaceChildren(pd, pn);
  el.title = el.title || s;
}

let liveSet = new Set();          // що взагалі можна позначити зараз
const openDirs = new Set();       // розгорнуті кинуті теки
const dirCache = {};              // їхній вміст, прочитаний один раз

function fmtSize(n) {
  if (n == null) return "";
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
  if (n >= 1048576) return Math.round(n / 1048576) + " MB";
  if (n >= 1024) return Math.round(n / 1024) + " KB";
  return n + " B";
}

async function toggleDir(path) {
  if (openDirs.has(path)) { openDirs.delete(path); renderFiles(); return; }
  openDirs.add(path);
  if (!dirCache[path]) {
    try {
      dirCache[path] = await api().list_new_folder(path);
    } catch (e) {
      openDirs.delete(path);
      return toast(clean(e), 8000);
    }
  }
  renderFiles();
}

/* Розділи списку. Порядок перевірок = порядок важливості: перший збіг виграє.

   Окремо стоїть третій випадок у першій групі — «ти вже змінив файл, який
   тримає хтось інший». Він виглядає як звичайна твоя робота, але здати його
   неможливо, і дізнатися про це аж наприкінці коміту — найгірший момент.
   Тому він угорі, а не серед свого. */
const LOCAL_STATES = ["modified", "added", "missing", "unversioned",
                      "replaced", "deleted", "conflicted"];
const isMine = f => LOCAL_STATES.includes(f.status);

const GROUPS = [
  { id: "attention", title: "Needs your decision",
    hint: "You cannot submit these until they are sorted out",
    match: f => f.status === "conflicted" || f.lock_stale ||
                (isMine(f) && f.lock_owner && !f.lock_mine) },
  { id: "mine", title: "Your work",
    hint: "Your changes and the files you hold",
    match: f => isMine(f) || f.lock_mine },
  { id: "others", title: "Locked by somebody else",
    hint: "Wait until they submit and release",
    match: f => f.lock_owner && !f.lock_mine },
  { id: "incoming", title: "Coming from the team",
    hint: "Click “Get latest” to pick these up",
    match: f => f.remote_change },
];

const collapsed = new Set();

function bucket(files) {
  const out = {};
  for (const g of GROUPS) out[g.id] = [];
  const rest = [];
  for (const f of files) {
    const g = GROUPS.find(x => x.match(f));
    (g ? out[g.id] : rest).push(f);
  }
  return { out, rest };
}

function groupHeader(g, n) {
  const h = document.createElement("div");
  h.className = "grp";
  const tw = document.createElement("span");
  tw.className = "gtw"; tw.textContent = collapsed.has(g.id) ? "▸" : "▾";
  const t = document.createElement("span");
  t.className = "gt"; t.textContent = g.title;
  const c = document.createElement("span");
  c.className = "gn"; c.textContent = n;
  const hint = document.createElement("span");
  hint.className = "gh"; hint.textContent = g.hint;
  h.append(tw, t, c, hint);
  h.onclick = () => {
    collapsed.has(g.id) ? collapsed.delete(g.id) : collapsed.add(g.id);
    renderFiles();
  };
  return h;
}

// Перемальовування без миготіння. Раніше список щоразу збирався з нуля
// (box.innerHTML = "" і тисяча нових вузлів), тож при кожному опитуванні
// скидалася прокрутка, зникала підсвітка під курсором і все видиме на мить
// «промигувало». Тепер рядок із тим самим підписом ПЕРЕЇЖДЖАЄ у новий
// порядок живим вузлом, а підміна відбувається одним replaceChildren() —
// браузер ніколи не бачить порожнього списку.
function reconcile(box, items) {
  const have = new Map();
  for (const n of box.children) if (n.dataset.k) have.set(n.dataset.k, n);
  const out = [];
  for (const [key, sig, make] of items) {
    const prev = have.get(key);
    if (prev && prev.dataset.s === sig) { out.push(prev); continue; }
    const node = make();
    node.dataset.k = key;
    node.dataset.s = sig;
    out.push(node);
  }
  const top = box.scrollTop;
  box.replaceChildren(...out);
  box.scrollTop = top;                // replaceChildren скидає прокрутку
}

// Перенос — це ДВА записи svn: нове місце (moved here) і старе (moved away).
// Людина робила одну дію, тож і бачить один рядок — нове місце; старе їде
// разом із ним при здачі (do_commit додає його сам). Винятки — конфлікт на
// старому місці: його треба бачити, бо там і вирішують.
const hiddenHalf = f => !!(f.moved_to && f.status !== "conflicted");

// Нове місце не здається, поки старе в конфлікті: svn відмовить.
function blockedMove(f, files) {
  return !!(f.moved_from && files.some(
    x => x.path === f.moved_from && x.status === "conflicted"));
}

/* Пошук у змінах — просто фільтр списку. «Виділити все» з пошуком бере лише
   видиме, а вибране, яке пошук сховав, лічильник називає окремо: здача
   відправляє все вибране, і сховане не має їхати непомітно. */
let filesQuery = "";
let filesShown = null;              // шляхи, які видно з пошуком; null — пошуку немає
$("files-q").oninput = () => { filesQuery = $("files-q").value; renderFiles(); };
searchBox("files-q", () => { filesQuery = ""; renderFiles(); });

function renderFiles() {
  const box = $("files");
  const all = (st && st.files) || [];
  const files = all.filter(f => !hiddenHalf(f));
  const ws = words(filesQuery);
  const shown = ws.length ? files.filter(f => hitAll(ws, [f.path, f.moved_from])) : files;
  filesShown = ws.length ? shown.map(f => f.path) : null;

  // прибираємо з вибору те, чого вже немає або що не можна здавати
  const live = new Set(files
    .filter(f => f.status !== "conflicted" && !(f.lock_owner && !f.lock_mine)
                 && !blockedMove(f, all))
    .map(f => f.path));
  // «виділити все» працює по верхньому рівню — і лише по тому, що видно
  liveSet = filesShown ? new Set([...live].filter(p => filesShown.includes(p))) : live;
  // Файли всередині кинутих тек у liveSet не входять (інакше лічильник рахував
  // би тисячі), але вибір із них треба зберігати — інакше позначене зникало б
  // при кожному опитуванні.
  const keep = new Set(live);
  for (const f of files) {
    if (!f.dir || !dirCache[f.path]) continue;
    for (const c of dirCache[f.path].files) keep.add(c.path);
  }
  for (const p of Array.from(selected)) if (!keep.has(p)) selected.delete(p);

  $("empty").textContent = files.length
    ? "Nothing here matches “" + filesQuery.trim() + "”"
    : "No local changes in “" + (st.name || "") + "” 🎉";
  $("empty").classList.toggle("hidden", shown.length !== 0);

  const { out, rest } = bucket(shown);
  // Згорнута група не має ховати конфлікт: людина згортає її вранці, а по
  // обіді конфлікт приїжджає й лишається невидимим до першої відмови здачі.
  if ((out.attention || []).some(f => f.status === "conflicted"))
    collapsed.delete("attention");
  const items = [];
  const put = f => {
    // у підпис іде все, від чого залежить вигляд рядка — інакше
    // перевикористаний вузол показував би вчорашній стан
    items.push(["f:" + f.path,
                JSON.stringify([f, selected.has(f.path), openDirs.has(f.path),
                                ICONS.get(extOf(f.path, f.dir || f.folder)) ? 1 : 0,
                                taskSig(f.path)]),
                () => fileRow(f)]);
    if (f.dir && openDirs.has(f.path)) childItems(items, f);
  };
  for (const g of GROUPS) {
    const rows = out[g.id];
    if (!rows.length) continue;
    const n = rows.length;
    items.push(["g:" + g.id, n + "|" + collapsed.has(g.id),
                () => groupHeader(g, n)]);
    if (!collapsed.has(g.id)) rows.forEach(put);
  }
  rest.forEach(put);
  reconcile(box, items);
  syncBar();
  wantIcons(shown.filter(f => !(f.dir || f.folder)).map(f => f.path),
            shown.some(f => f.dir || f.folder));
}

function fileRow(f) {
    const blocked = f.status === "conflicted" || !!(f.lock_owner && !f.lock_mine)
                    || blockedMove(f, (st && st.files) || []);
    const row = document.createElement("div");
    row.className = "f" + (f.status === "conflicted" ? " conflict" : "");

    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = selected.has(f.path); cb.disabled = blocked;
    cb.onchange = () => {
      cb.checked ? selected.add(f.path) : selected.delete(f.path); syncBar();
    };

    if (f.dir) {
      // кинута тека: розгортається на вимогу, бо всередині можуть бути тисячі
      // файлів, а такий список щоразу перемальовувався б і був би нечитабельним
      const tw = document.createElement("button");
      tw.className = "twisty";
      tw.textContent = openDirs.has(f.path) ? "▾" : "▸";
      tw.onclick = () => toggleDir(f.path);
      row.append(tw);
    }

    const p = document.createElement("div");
    p.className = "p split" + (f.dir ? " dirname" : " link");
    splitPath(p, f.path);
    if (f.dir) {
      p.title = "click the triangle to see what is inside";
      p.onclick = () => toggleDir(f.path);
    } else {
      p.title = "show what happened to this file";
      p.onclick = () => openHistory(f.path);
    }
    const folder = !!(f.dir || f.folder);
    row.append(cb, iconEl("fico", f.path, folder, folder ? "📁" : "📄"), p);

    if (f.status_text) row.append(chip(f.status_text, f.status));
    if (f.moved_from && f.status !== "conflicted") {
      const was = parentOf(f.moved_from);
      const from = chip("from " + (was ? was + "/" : "the project root"), "moved");
      from.title = "moved from " + f.moved_from + " — it goes to the server as a move, " +
                   "with its history";
      row.append(from);
    }
    if (f.remote_change) row.append(chip("⬇ newer on the server", "remote"));
    const tc = taskChip(f.path);
    if (tc) row.append(tc);
    if (f.dir) {
      row.append(chip(f.n_files + (f.counted_all === false ? "+" : "") +
                      (f.n_files === 1 ? " file" : " files") +
                      (f.bytes ? " · " + fmtSize(f.bytes) : "")));
    }

    if (f.status === "conflicted" && f.conflict_kind === "moved") {
      // Ти переніс файл, а колега тим часом його змінив. «Лишити мій
      // перенос» тут безпечне: зміна колеги їде у файл на новому місці
      // (svn resolve --accept mine-conflict, перевірено дослідом). Звичне
      // «keep my file» (--accept working) її б мовчки викинуло.
      const dest = f.moved_to || "";
      row.append(mini("Keep my move", "", () => {
        ask({
          title: "Keep your move?",
          lines: ["You moved “" + baseOf(f.path) + "” to “" +
                  (parentOf(dest) || "the project root") + "”, and meanwhile a " +
                  "colleague changed it.",
                  "Their change goes into the file at its new place — nothing of " +
                  "theirs is lost. You still have to submit the move."],
          ok: "Keep my move",
        }).then(a => {
          if (a.ok) act("do_resolve", [[f.path], true, "mine"],
                        "Bringing their change to the new place…");
        });
      }));
      row.append(mini("Put it back", "danger", () => {
        ask({
          title: "Undo your move?",
          lines: ["“" + baseOf(f.path) + "” goes back to “" +
                  (parentOf(f.path) || "the project root") + "” — with your " +
                  "colleague’s change.",
                  "Your copy from the new place goes to “Safety copies” first."],
          ok: "Put it back", danger: true,
        }).then(a => {
          if (a.ok) act("do_resolve", [[f.path], false, "theirs"],
                        "Putting it back…");
        });
      }));
    } else if (f.status === "conflicted") {
      const k = f.conflict_kind || "text";
      const moved = k === "tree" || k === "obstructed";
      // Кожен вид конфлікту вимагає СВОЇХ слів: «взяти версію колеги» на
      // видаленому файлі означає «погодитись, що файлу більше немає», і
      // сказати це треба прямо, а не ховати за спільним формулюванням.
      const why = {
        text: [],
        tree: ["Your colleague moved or deleted this file while you were " +
               "working on it."],
        obstructed: ["Your own file is sitting where the team’s file " +
                     "should be. Nothing of yours has been overwritten yet."],
        prop: ["The file’s contents are fine — only its settings clash."],
      }[k];

      row.append(mini(moved ? "Keep my file" : "Keep my version", "", async () => {
        const pics = await conflictPics(f, k);
        ask({
          title: moved ? "Keep your file?" : "Keep your version?",
          images: pics,
          lines: why.concat([
            moved ? "“" + f.path + "” stays as yours and goes back " +
                    "to the project as a new file."
                  : "Your colleague’s version of “" + f.path +
                    "” will be thrown away.",
            "A copy of the file as it is right now goes to “Safety " +
            "copies” first."]),
          ok: moved ? "Keep my file" : "Keep mine", danger: true,
        }).then(a => {
          if (a.ok) act("do_resolve", [[f.path], true, "mine"],
                        "Keeping your version…");
        });
      }));

      row.append(mini(moved ? "Take what the team has" :
                      "Take my colleague’s version", "danger", async () => {
        const pics = await conflictPics(f, k);
        ask({
          title: moved ? "Go with the team’s version?"
                       : "Take your colleague’s version?",
          images: pics,
          lines: why.concat([
            moved ? "“" + f.path + "” will disappear from your " +
                    "folder, the same as it did for everybody else."
                  : "Your changes in “" + f.path + "” will be gone.",
            "A copy goes to “Safety copies” first — that is the " +
            "only way back.",
            { text: "Nothing else can undo this.", bad: true }]),
          ok: moved ? "Go with the team" : "Take theirs", danger: true,
        }).then(a => {
          if (a.ok) act("do_resolve", [[f.path], false, "theirs"],
                        "Taking your colleague’s version…");
        });
      }));

      // Третій вихід — для того, хто вже звів обидві правки руками. Без нього
      // «keep my version» підставляла доконфліктну копію й тихо викидала цю
      // роботу. Для бінарника змісту не має: руками .blend не зводять.
      if (k === "text" && !f.binary) {
        row.append(mini("I sorted it out myself", "", () => {
          ask({
            title: "Use the file as it is now?",
            lines: ["Pick this only if you opened “" + f.path + "” " +
                    "and merged both versions by hand.",
                    "APSVN will take exactly what is on your disk right now " +
                    "and mark the conflict as done."],
            ok: "Use what I have",
          }).then(a => {
            if (a.ok) act("do_resolve", [[f.path], true, "working"],
                          "Marking it sorted…");
          });
        }));
      }
    } else {
      if (f.moved_from && !blockedMove(f, (st && st.files) || [])) {
        // Повернення — справжнє «скасувати»: svn упізнає його, і статус
        // стає чистим; зміни, зроблені після переносу, лишаються у файлі.
        // Коли старе місце в конфлікті, повертати нікуди — вирішують там.
        row.append(mini("↶ Move back", "", () =>
          act("move_back", [f.path], "Moving it back…")));
      }
      if (f.status === "modified" || f.status === "missing") {
        row.append(mini("✖ Discard my changes", "danger", () => {
          ask({
            title: "Discard your changes?",
            lines: ["“" + f.path + "” will become what is on the server right now.",
                    { text: "Everything done since the last submit will be gone for good.",
                      bad: true }],
            ok: "Discard my changes", danger: true,
          }).then(a => {
            if (a.ok) act("do_revert", [[f.path]], "Discarding changes…");
          });
        }));
      }
      // Теку не займають — займають файли. І лише ті, що вже є на сервері:
      // новий чи щойно перенесений файл svn зайняти не дасть (його там ще
      // немає), тож кнопка лише відмовляла б.
      if (!f.dir && f.status !== "added" && f.status !== "unversioned") {
        const lb = document.createElement("button");
        lb.className = "lockbtn";
        if (f.lock_stale) {
          lb.classList.add("stale"); lb.textContent = "your lock was removed — get latest";
          lb.onclick = () => getLatest("Getting latest…");
        } else if (f.lock_mine) {
          lb.classList.add("mine"); labelEl(lb, "🔒 Mine · release");
          lb.onclick = () => act("do_unlock", [[f.path]], "Releasing…");
        } else if (f.lock_owner) {
          lb.classList.add("other"); labelEl(lb, "🔒 " + f.lock_owner);
          lb.disabled = true;
          lb.title = "locked until your colleague submits their work";
        } else {
          labelEl(lb, "🔓 Lock");
          lb.onclick = () => act("do_lock", [[f.path]], "Locking…");
        }
        row.append(lb);
      }
    }
    return row;
}

/* Вміст розгорнутої теки. Позначена тека означає «здати все, що в ній», тож
   галочки всередині тоді стоять і не редагуються — інакше було б незрозуміло,
   що саме поїде. */
// Вміст розгорнутої теки — такими самими ключованими записами, як і верхній
// рівень: у кинутій теці буває пара тисяч файлів, і саме вони мигали
// найпомітніше.
function childItems(items, dir) {
  const data = dirCache[dir.path];
  if (!data) {
    items.push(["cw:" + dir.path, "wait", () => {
      const w = document.createElement("div");
      w.className = "child dim"; w.textContent = "reading folder…";
      return w;
    }]);
    return;
  }
  const whole = selected.has(dir.path);
  for (const c of data.files) {
    const on = whole || selected.has(c.path);
    items.push(["c:" + c.path,
                JSON.stringify([c, on, whole,
                                ICONS.get(extOf(c.path, false)) ? 1 : 0]), () => {
      const row = document.createElement("div");
      row.className = "f child";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = on;
      cb.disabled = whole;
      cb.onchange = () => {
        cb.checked ? selected.add(c.path) : selected.delete(c.path);
        syncBar();
      };
      const p = document.createElement("div");
      p.className = "p";
      p.textContent = c.path.slice(dir.path.length + 1);
      p.title = c.path;
      row.append(cb, iconEl("fico", c.path, false, "📄"), p);
      if (c.binary) row.append(chip("needs locking", ""));
      return row;
    }]);
  }
  if (data.truncated) {
    items.push(["ct:" + dir.path, "cut", () => {
      const w = document.createElement("div");
      w.className = "child dim";
      w.textContent = "…too many files to list them all — tick the folder itself " +
                      "to submit everything inside";
      return w;
    }]);
  }
}

function syncBar() {
  const n = selected.size, m = liveSet.size;
  labelEl($("b-commit"), n ? "⬆ Submit (" + n + ")" : "⬆ Submit");

  const bar = $("selbar"), cb = $("sel-all");
  bar.classList.toggle("hidden", !((st && st.files) || []).length);
  const allTop = m > 0 && [...liveSet].every(p => selected.has(p));
  cb.disabled = m === 0;
  cb.checked = allTop;
  // проміжний стан: позначено частину — інакше клік по «виділити все» після
  // ручного вибору виглядав би як «зняти все»
  cb.indeterminate = !allTop && n > 0;
  $("sel-all-t").textContent = allTop ? "Deselect all" : "Select all";
  const unseen = filesShown ? [...selected].filter(
    p => !filesShown.some(s => p === s || p.startsWith(s + "/"))).length : 0;
  $("sel-count").textContent = m
    ? (n ? n + " selected" + (unseen ? " · " + unseen + " not shown by the search" : "")
         : "Nothing selected")
    : filesShown ? "none of these can be submitted" : "nothing here can be submitted";

  // «і відправити на перевірку» — лише коли серед вибраного справді є файл
  // твоєї задачі, яку ще можна туди відправити. Інакше галочки немає зовсім:
  // порожній вимикач під рукою щодня лише збиває.
  const rt = reviewTasks();
  $("c-review-l").classList.toggle("hidden", !rt.length);
  if (!rt.length) $("c-review").checked = false;
  $("c-review-t").textContent = rt.length === 1
    ? "Send “" + rt[0].name + "” to review"
    : "Send " + rt.length + " tasks to review";
}

$("sel-all").onchange = () => {
  if ($("sel-all").checked) for (const p of liveSet) selected.add(p);
  else if (filesShown) for (const p of liveSet) selected.delete(p);   // лише видиме
  else selected.clear();
  renderFiles();
};

/* --- історія одного файлу й відновлення версії ------------------------- */

async function openHistory(path) {
  busy(true, "Reading this file’s history…");
  try {
    hist = await api().file_history(path);
  } catch (e) { busy(false); return toast(clean(e), 8000); }
  busy(false);
  renderHistory();
  showView("file");
}

function renderHistory() {
  $("fh-title").textContent = "What happened to “" + hist.path + "”";
  const note = $("fh-note");
  // відкат поверх незданих змін знищив би їх безповоротно — тому не питаємо,
  // а відмовляємо, і одразу даємо обидва законні виходи
  if (hist.dirty) {
    note.innerHTML = "";
    note.append(document.createTextNode(
      "This file has changes you haven’t submitted. Submit them or discard them first — " +
      "otherwise they are gone for good. "));
    note.append(mini("⬆ Go to submit", "", () => {
      selected.add(hist.path); showView("files"); renderFiles();
      $("c-msg").focus();
    }));
    note.append(mini("✖ Discard my changes", "danger", () => {
      ask({
        title: "Discard your changes?",
        lines: ["“" + hist.path + "” will become what is on the server right now.",
                { text: "Everything done since the last submit will be gone for good.",
                  bad: true }],
        ok: "Discard my changes", danger: true,
      }).then(a => {
        if (a.ok)
          act("do_revert", [[hist.path]], "Discarding changes…")
            .then(() => openHistory(hist.path));
      });
    }));
    note.classList.remove("hidden");
  } else if (hist.locked_by) {
    note.textContent = "This file is locked by " + hist.locked_by +
      ". You can bring back a version once they submit their work.";
    note.classList.remove("hidden");
  } else {
    note.classList.add("hidden");
  }

  const box = $("fh-rows"); box.innerHTML = "";
  if (!hist.rows.length) {
    box.innerHTML = "<div class='empty'>No history yet — this file was never submitted</div>";
    return;
  }
  // «Ця версія — у тебе». Для незміненого файлу svn знає це сам: це
  // найновіша з історії, не новіша за ревізію файлу в копії. Для зміненого —
  // див. markDiskVersion нижче.
  let have = null;
  if (!hist.dirty && hist.base != null)
    have = (hist.rows.find(r => Number(r.rev) <= hist.base) || {}).rev || null;
  const ACT = { A: "added", M: "changed", D: "deleted", R: "replaced" };
  const withPics = srvOn() && PREVIEWABLE.test(hist.path);
  for (const r of hist.rows) {
    const d = document.createElement("div"); d.className = "hr";
    d.dataset.rev = r.rev;
    if (withPics) {
      const th = document.createElement("div");
      th.className = "hr-thumb";
      d.append(th);
    }
    const body = document.createElement("div"); body.className = "hr-main";
    const head = document.createElement("div"); head.className = "meta";
    head.textContent = "commit " + r.rev + " · " + r.author + " · " + r.date +
      (ACT[r.action] ? " · " + ACT[r.action] : "");
    if (String(r.rev) === String(have)) {
      head.append(" ", chip("you have this version", "have"));
    }
    const m = document.createElement("div"); m.className = "m";
    m.textContent = r.msg || "(no note)";
    body.append(m, head);
    if (r.renamed_from) {
      const rn = document.createElement("div"); rn.className = "dim";
      rn.textContent = "back then it was called “" + r.renamed_from + "”";
      body.append(rn);
    }
    const bar = document.createElement("div"); bar.className = "hr-bar";
    bar.append(mini("👁 Save a copy…", "", () => saveAs(r.rev)));
    const rb = mini("⟲ Bring back this version", "warn", () => restore(r));
    rb.disabled = !!(hist.dirty || hist.locked_by);
    bar.append(rb);
    body.append(bar);
    d.append(body);
    box.append(d);
  }
  if (withPics || hist.dirty) versionPics(hist.path);
}

/* Картинки версій — із сервера, одним запитом на весь файл: він сам іде
   крізь перейменування і віддає по картинці на кожен різний вміст. Коли
   відповідь доїхала, людина могла вже відкрити інший файл — тоді мовчимо. */
async function versionPics(path) {
  let v = null;
  try { v = await api().file_versions(path); } catch (e) { v = null; }
  if (!hist || hist.path !== path || view !== "file" || !v || !v.ok) return;
  for (const row of document.querySelectorAll("#fh-rows .hr")) {
    const got = v.versions[row.dataset.rev];
    const th = row.querySelector(".hr-thumb");
    if (!th) continue;
    if (got && got.preview) {
      const im = document.createElement("img");
      im.src = got.preview; im.alt = "";
      th.replaceChildren(im);
    } else if (got && got.state === "pending") {
      th.textContent = "preparing…";
      th.title = "the server has not made a picture of this version yet";
    }
  }
  if (hist.dirty) markDiskVersion(path);
}

/* Файл змінено, тож svn не скаже, котра це версія. Але вміст може
   збігатися з однією з них — скажімо, людина щойно повернула стару й ще не
   здала. Сервер дає SHA-1 кожної версії; порахувати свою — нічого не качаючи.
   Великий файл читається секунди, тому це окремий крок, а не частина відкриття. */
async function markDiskVersion(path) {
  let w = null;
  try { w = await api().which_version(path); } catch (e) { w = null; }
  if (!hist || hist.path !== path || view !== "file" || !w || !w.rev) return;
  const row = document.querySelector("#fh-rows .hr[data-rev='" + w.rev + "']");
  const head = row && row.querySelector(".meta");
  if (head) head.append(" ", chip("your file on disk is this version — not submitted", "have"));
}

async function saveAs(rev) {
  busy(true, "Fetching the old version… a big file can take a while");
  try { toast(await api().save_version_as(hist.path, rev), 9000); }
  catch (e) { toast(clean(e), 9000); }
  busy(false);
}

function restore(r) {
  const lines = ["This will not touch the history: the old version becomes the " +
                 "newest one, and you still have to submit it.",
                 "A copy of your current file is kept aside — see “Safety copies”."];
  if (hist.binary)
    lines.push({ text: "If this file is open in Blender right now, close it. " +
                       "Otherwise Blender will write back what it holds in " +
                       "memory and the version you brought back will be gone.",
                 warn: true });
  ask({
    title: "Bring back the version from " + r.date + "?",
    facts: [["File", hist.path], ["From", "commit " + r.rev],
            ["Author", r.author]],
    lines: lines,
    ok: "Bring it back",
  }).then(a => {
    if (!a.ok) return;
    busy(true, "Bringing back commit " + r.rev + "… a big file can take a while");
    api().restore_version(hist.path, r.rev)
      .then(m => { busy(false); toast(m, 10000); })
      .catch(e => { busy(false); fail(e, 10000); })
      .then(() => { showView("files"); return refresh(); });
  });
}

/* --- провідник проєкту --------------------------------------------------
   Тека приходить БЕЗ мережі (див. explorer.py): диск + локальний svn +
   остання синхронізація. Тому навігація миттєва, а перемальовування —
   ключоване, як у списку змін: рядок із тими самими даними переживає
   оновлення тим самим вузлом, і нічого не блимає. Уже бачену теку показуємо
   з пам'яті одразу, а свіжу відповідь накладаємо поверх, коли приїде. */

let brPath = "", brSel = null;
let brDir = null;                 // остання намальована тека
let brPainted = null;             // яку теку малювали — щоб знати, чи гортати вгору
const brCache = new Map();        // тека -> її останній вміст
let brNav = 0;                    // номер запиту: запізнілі відповіді — за борт
const brBack = [], brFwd = [];    // назад / вперед, як у будь-якому провіднику
const brPick = new Set();         // вибрані рядки (Ctrl, Shift)
let brAnchor = null;              // від чого рахувати Shift-діапазон
let brSelSig = null;              // з якими даними малювали бічну панель
// дерево: які теки розгорнуті і що всередині кожної (кешуємо, бо той
// самий browse уже приніс список підтек — другий запит зайвий)
const treeOpen = new Set([""]);
let treeKids = {};

function resetExplorer() {
  brQuery = ""; setQ("br-q", "");
  brPath = ""; brSel = null; brDir = null; brPainted = null; brSelSig = null;
  brCache.clear(); brBack.length = 0; brFwd.length = 0;
  brPick.clear(); brAnchor = null;
  treeKids = {}; treeOpen.clear(); treeOpen.add("");
}

const brEntry = p => (brDir && brDir.entries.find(e => e.path === p)) || null;
const parentOf = p => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
const baseOf = p => p.slice(p.lastIndexOf("/") + 1);

async function openDir(path, how) {
  how = how || {};
  // будь-який перехід (тека, крихти, дерево, назад) — це вихід із пошуку
  if (brQuery) { brQuery = ""; setQ("br-q", ""); }
  const mine = ++brNav;
  const moving = path !== brPath || !brDir;
  if (moving && brDir && !how.history) {
    brBack.push(brPath);
    brFwd.length = 0;
  }
  if (moving) {
    brPath = path;
    brPick.clear(); brSel = null; brAnchor = null; brSelSig = null;
    sideEmpty();
    const cached = brCache.get(path);
    if (cached) paintDir(cached);            // миттєво — з пам'яті
    else $("br-list").classList.add("loading");
  }
  let d;
  try {
    d = await api().browse(path);
  } catch (e) {
    if (mine !== brNav) return;
    $("br-list").classList.remove("loading");
    brCache.delete(path);
    // Теки не стало (перенесли, видалили) — не лишаємо людину в порожнечі,
    // а піднімаємося до того, що існує.
    if (path) {
      toast(clean(e), 6000);
      return openDir(parentOf(path), { history: true });
    }
    return toast(clean(e), 8000);
  }
  if (mine !== brNav) return;                // людина вже відкрила іншу
  $("br-list").classList.remove("loading");
  brCache.set(d.path, d);
  paintDir(d);
}

// Оновити поточну теку на місці: після синхронізації, дії, приїзду іконок.
// Посеред пошуку — оновити знайдене, а не викинути людину з нього.
function refreshDir() {
  if (view !== "browse") return;
  if (brQuery) return findInProject(brQuery, true);
  if (brDir) return openDir(brPath, { history: true });
}

/* Пошук по всьому проєкту (finder.py): на місці вмісту теки — знайдене, з
   тим самим рядком, вибором, панеллю, перетягуванням і меню, що й у теці.
   brDir тоді — «тека знайденого» без батька; будь-який перехід її знімає. */
let brQuery = "";                 // що шукають; "" — звичайна тека
let brFindTimer = null;
$("br-q").oninput = () => {
  clearTimeout(brFindTimer);
  brFindTimer = setTimeout(() => findInProject($("br-q").value), 220);
};
searchBox("br-q", () => { clearTimeout(brFindTimer); findInProject(""); });
$("br-q").addEventListener("keydown", ev => {
  if (ev.key !== "Enter") return;
  clearTimeout(brFindTimer);
  findInProject($("br-q").value);
});

async function findInProject(q, quiet) {
  const query = String(q || "").trim();
  if (!query) {
    if (!brQuery) return;
    brQuery = "";
    const c = brCache.get(brPath);
    if (c) paintDir(c);                      // одразу назад, до теки, з пам'яті
    return openDir(brPath, { history: true });
  }
  brQuery = query;
  const mine = ++brNav;
  if (!quiet) $("br-list").classList.add("loading");
  let d;
  try { d = await api().search_files(query); }
  catch (e) {
    if (mine === brNav) $("br-list").classList.remove("loading");
    return fail(e);
  }
  if (mine !== brNav || brQuery !== query) return;
  $("br-list").classList.remove("loading");
  paintFound(d, query);
}

function paintFound(d, query) {
  brDir = { path: brPath, parent: null, entries: d.entries, truncated: false,
            found: query };
  const n = d.total || 0;
  $("br-count").textContent = !n ? "nothing found"
    : (n === 1 ? "1 found" : n + " found") +
      (n > d.entries.length ? " — showing the first " + d.entries.length : "") +
      (d.partial ? " (the project is too big to search all of it)" : "");
  renderDir(brDir);
  syncNav();
  if (brPainted !== "?" + query) $("br-list").scrollTop = 0;
  brPainted = "?" + query;
  keepPick();
}

function paintDir(d) {
  brDir = d;
  treeKids[d.path] = d.entries.filter(e => e.kind === "dir" && !e.link);
  let acc = "";
  treeOpen.add("");
  for (const part of (d.path ? d.path.split("/") : [])) {
    acc = acc ? acc + "/" + part : part;
    treeOpen.add(acc);
  }
  renderCrumbs(d);
  renderDir(d);
  renderTree();
  fillTree();
  syncNav();
  if (brPainted !== d.path) $("br-list").scrollTop = 0;   // нова тека — з початку
  brPainted = d.path;
  keepPick();
}

// Перехід одразу вглиб («Open in the Explorer tab» із задачі, пошук) розкриває
// в дереві всіх предків, а прочитана лише остання тека — решта висіла на
// «reading…» назавжди: читати їх ніхто не брався. Дочитуємо у фоні.
let treeFilling = false;
async function fillTree() {
  if (treeFilling) return;
  treeFilling = true;
  try {
    for (const p of [...treeOpen]) {
      if (treeKids[p]) continue;
      try {
        const d = brCache.get(p) || await api().browse(p);
        brCache.set(d.path, d);
        treeKids[p] = d.entries.filter(e => e.kind === "dir" && !e.link);
      } catch (e) {
        treeOpen.delete(p);           // не вийшло — гілку згортаємо, а не висимо
      }
    }
  } finally {
    treeFilling = false;
  }
  renderTree();
}

// Вибране могло змінитися (лок узяли, файл зник). Бічну панель
// перемальовуємо лише тоді — не щоразу, інакше вона блимала б щоопитування.
function keepPick() {
  for (const p of [...brPick]) if (!brEntry(p)) brPick.delete(p);
  if (brSel && !brEntry(brSel)) brSel = [...brPick].pop() || null;
  if (brPick.size > 1) renderMulti();
  else if (!brSel) { if (brSelSig) { brSelSig = null; sideEmpty(); } }
  else if (JSON.stringify(brEntry(brSel)) !== brSelSig) showSide(brEntry(brSel));
  syncPick();
}

$("br-back").onclick = () => goBack();
$("br-fwd").onclick = () => goFwd();
$("br-up").onclick = () => goUp();

function syncNav() {
  $("br-back").disabled = !brBack.length;
  $("br-fwd").disabled = !brFwd.length;
  $("br-up").disabled = !brDir || brDir.parent === null;
}

function goBack() {
  if (!brBack.length) return;
  brFwd.push(brPath);
  openDir(brBack.pop(), { history: true });
}
function goFwd() {
  if (!brFwd.length) return;
  brBack.push(brPath);
  openDir(brFwd.pop(), { history: true });
}
function goUp() {
  if (brDir && brDir.parent !== null) openDir(brDir.parent);
}

/* --- дерево тек ---------------------------------------------------------- */

async function treeToggle(path) {
  if (treeOpen.has(path)) {
    treeOpen.delete(path);
    renderTree();
    return;
  }
  treeOpen.add(path);
  if (!treeKids[path]) {
    renderTree();                       // одразу показуємо «читаю…»
    try {
      const d = await api().browse(path);
      brCache.set(d.path, d);
      treeKids[path] = d.entries.filter(e => e.kind === "dir" && !e.link);
    } catch (e) {
      treeOpen.delete(path);
      renderTree();
      return toast(clean(e), 8000);
    }
  }
  renderTree();
}

function treeRow(item, depth) {
  const path = item ? item.path : "";
  const open = treeOpen.has(path);
  const row = document.createElement("div");
  row.className = "tn" + (path === brPath ? " on" : "");
  row.style.paddingLeft = (6 + depth * 13) + "px";

  const tw = document.createElement("span");
  tw.className = "tw" + (item && item.nested ? " empty" : "");
  tw.textContent = open ? "▾" : "▸";
  tw.onclick = ev => { ev.stopPropagation(); treeToggle(path); };
  row.append(tw);

  const ic = document.createElement("span");
  ic.className = "ti";
  ic.append(ico(item ? (item.nested ? "cube" : (open ? "folder-open" : "folder")) : "folder"));
  const lb = document.createElement("span");
  lb.className = "tl";
  lb.textContent = item ? item.name : ((st && st.name) || "project");
  row.append(ic, lb);
  if (item && item.new_inside) {
    const d = document.createElement("span");
    d.className = "dot"; d.title = "somebody submitted something in here";
    row.append(d);
  }
  if (item && item.mine_inside) {
    const d = document.createElement("span");
    d.className = "dot mine"; d.title = "you have unsubmitted work in here";
    row.append(d);
  }
  row.onclick = () => { if (path !== brPath) openDir(path); };
  if (!(item && item.nested)) dropTarget(row, path);
  return row;
}

// Ключоване, як і список: розгорнули теку — додалися її рядки, решта дерева
// лишилася тими самими вузлами.
function renderTree() {
  const items = [];
  const walk = (item, depth) => {
    const path = item ? item.path : "";
    const open = treeOpen.has(path), kids = treeKids[path];
    items.push(["t:" + path,
                JSON.stringify([item ? [item.name, item.new_inside, item.mine_inside,
                                        item.nested] : (st && st.name),
                                depth, open, path === brPath]),
                () => treeRow(item, depth)]);
    if (!open) return;
    if (!kids) {
      items.push(["w:" + path, String(depth), () => {
        const w = document.createElement("div");
        w.className = "tn"; w.style.paddingLeft = (6 + (depth + 1) * 13) + "px";
        w.innerHTML = "<span class='tw empty'></span><span class='tl dim'>reading…</span>";
        return w;
      }]);
      return;
    }
    for (const k of kids) walk(k, depth + 1);
  };
  walk(null, 0);
  reconcile($("br-tree"), items);
}

function renderCrumbs(d) {
  const box = $("crumbs");
  box.innerHTML = "";
  const parts = d.path ? d.path.split("/") : [];
  const mk = (label, target, last) => {
    const b = document.createElement("button");
    b.className = "crumb" + (last ? " last" : "");
    b.textContent = label;
    if (!last) {
      b.onclick = () => openDir(target);
      dropTarget(b, target);                 // тягнути на рівень вище — сюди
    }
    return b;
  };
  box.append(mk((st && st.name) || "project", "", parts.length === 0));
  let acc = "";
  parts.forEach((p, i) => {
    acc = acc ? acc + "/" + p : p;
    const sep = document.createElement("span");
    sep.className = "crumb-sep"; sep.textContent = "›";
    box.append(sep, mk(p, acc, i === parts.length - 1));
  });
  const n = d.entries.length;
  $("br-count").textContent = n + (n === 1 ? " item" : " items") +
    (d.truncated ? " (too many to list them all)" : "");
}

function renderDir(d) {
  const box = $("br-list");
  const items = [];
  if (d.parent !== null) items.push(["up", "up:" + d.parent, () => upRow(d.parent)]);
  if (!d.entries.length) {
    items.push(["empty", "empty:" + (d.found || ""), () => {
      const e = document.createElement("div");
      e.className = "empty";
      e.textContent = d.found ? "Nothing called “" + d.found + "” in this project"
                              : "This folder is empty";
      return e;
    }]);
  }
  for (const it of d.entries) {
    items.push(["e:" + it.path,
                JSON.stringify([it, ICONS.get(extOf(it.name, it.kind === "dir")) ? 1 : 0,
                                taskSig(it.path), nativeDrag]),
                () => entryRow(it)]);
  }
  reconcile(box, items);
  syncPick();
  wantIcons(d.entries.filter(e => e.kind !== "dir").map(e => e.name),
            d.entries.some(e => e.kind === "dir"));
}

function upRow(parent) {
  const up = document.createElement("div");
  up.className = "e dir up";
  up.innerHTML = "<div class='ico'>↰</div>";
  const nm = document.createElement("div");
  nm.className = "nm"; nm.textContent = "..";
  up.append(nm);
  up.onclick = () => openDir(parent);
  dropTarget(up, parent);
  return up;
}

// Вибір малюємо класами, а не перебудовою: рядки ті самі, змінилась лише
// підсвітка — нема чого знищувати й будувати наново.
function syncPick() {
  for (const n of $("br-list").children) {
    const k = n.dataset.k || "";
    if (!k.startsWith("e:")) continue;
    const p = k.slice(2);
    n.classList.toggle("on", brPick.has(p));
    n.classList.toggle("focus", p === brSel && brPick.size > 1);
  }
}

function entryRow(it) {
  const row = document.createElement("div");
  row.className = "e " + it.kind + (it.on_disk ? "" : " ghost-row");
  const isDir = it.kind === "dir";
  const plain = !it.nested && !it.link;      // справжня тека проєкту

  // Ярлик лишається ярликом: система дала б іконку цілі, а тут важливо саме
  // те, що це не справжня тека проєкту.
  row.append(it.link ? iconEl("ico", "", false, "🔗")
                     : iconEl("ico", it.name, isDir,
                              isDir ? "📁" : (it.binary ? "🎬" : "📄")));

  const nm = document.createElement("div");
  nm.className = "nm"; nm.textContent = it.name; nm.title = it.path;
  if (it.where !== undefined) {              // знайдене пошуком: де воно лежить
    const w = document.createElement("span");
    w.className = "where";
    w.textContent = it.where ? "in " + it.where : "in the project root";
    nm.append(w);
  }
  if (isDir && plain) {
    nm.onclick = ev => {
      if (!ev.ctrlKey && !ev.shiftKey && !ev.metaKey) openDir(it.path);
    };
  }
  row.append(nm);

  row.addEventListener("mousedown", ev => rowDown(ev, it));
  row.addEventListener("mouseup", ev => rowUp(ev, it));
  row.ondblclick = () => {
    if (isDir) { if (plain) openDir(it.path); }
    else if (it.openable && it.on_disk) openIt(it);
  };
  row.oncontextmenu = ev => rowMenu(ev, it);
  // Без нативного перетягування (не Windows) тягнемо засобами сторінки —
  // лише між теками. На Windows рядок НЕ draggable: інакше вебвʼю почав би
  // власне перетягування, яке нічого не вміє віддати Blender.
  if (nativeDrag === false && it.on_disk) {
    row.draggable = true;
    row.ondragstart = ev => pageDragStart(ev, it);
    row.ondragend = pageDragEnd;
  }
  if (isDir && plain) dropTarget(row, it.path);

  if (isDir && plain) {
    // Теки svn не блокує — блокуємо все, що в них. Числа беремо з сервера
    // ПЕРЕД дією, щоб у діалозі стояла правда, а не обіцянка.
    row.append(still(mini("🔓 Lock folder", "", ev => {
      ev.stopPropagation();
      folderLock(it);
    })));
  }
  if (it.nested) row.append(chip("separate project", ""));
  if (it.link) row.append(chip("shortcut", ""));
  if (isTemplates(it.path)) {
    const c = chip("studio templates", "tpl");
    c.title = "starting files for new shots — the server copies them when shots are created";
    row.append(c);
  }
  if (it.new_inside) row.append(chip("new inside", "remote"));
  if (it.status && !["normal", "none", "unversioned"].includes(it.status))
    row.append(chip(it.status_text, it.status));
  if (it.status === "unversioned" && it.on_disk) row.append(chip("new", "unversioned"));
  if (it.remote_change && it.on_disk) row.append(chip("⬇ newer on the server", "remote"));
  if (!it.on_disk) row.append(chip("⬇ not downloaded yet", "remote"));
  if (plain) {
    const tc = taskChip(it.path);
    if (tc) row.append(still(tc));
  }

  if (!isDir) {
    const lb = document.createElement("button");
    lb.className = "lockbtn";
    if (it.lock_stale) {
      lb.classList.add("stale"); lb.textContent = "lock removed";
      lb.onclick = ev => { ev.stopPropagation(); getLatest("Getting latest…"); };
    } else if (it.lock_mine) {
      lb.classList.add("mine"); labelEl(lb, "🔒 Mine");
      lb.onclick = ev => {
        ev.stopPropagation();
        act("do_unlock", [[it.path]], "Releasing…");
      };
    } else if (it.lock_owner) {
      lb.classList.add("other"); labelEl(lb, "🔒 " + it.lock_owner);
      lb.disabled = true;
      lb.title = "locked until your colleague submits their work";
    } else if (it.on_disk && !["unversioned", "added"].includes(it.status)) {
      labelEl(lb, "🔓 Lock");
      lb.onclick = ev => {
        ev.stopPropagation();
        act("do_lock", [[it.path]], "Locking…");
      };
    }
    // Порожню кнопку не малюємо: нескачаному чи новому файлу займати нічого,
    // а пуста «пігулка» в рядку виглядала як поламка.
    if (lb.textContent) row.append(still(lb));
  }

  const sz = document.createElement("div");
  sz.className = "sz"; sz.textContent = it.size == null ? "" : fmtSize(it.size);
  const dt = document.createElement("div");
  dt.className = "dt"; dt.textContent = it.mtime || "";
  row.append(sz, dt);
  return row;
}

// Кнопка в рядку — це кнопка, а не початок вибору чи перетягування.
function still(el) {
  el.addEventListener("mousedown", ev => ev.stopPropagation());
  return el;
}

/* --- вибір: клік, Ctrl, Shift — як у файловому менеджері ------------------ */
let dragCand = null;              // натиснули на рядок — може, зараз потягнуть

function rowDown(ev, it) {
  if (ev.button !== 0) return;
  const p = it.path;
  if (ev.ctrlKey || ev.metaKey) {
    if (brPick.has(p)) brPick.delete(p); else brPick.add(p);
    brAnchor = p;
    brSel = brPick.has(p) ? p : ([...brPick].pop() || null);
    syncPick();
    return showSelection();
  }
  if (ev.shiftKey && brAnchor && brDir) {
    const order = brDir.entries.map(e => e.path);
    const a = order.indexOf(brAnchor), b = order.indexOf(p);
    if (a >= 0 && b >= 0) {
      brPick.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) brPick.add(order[i]);
      brSel = p;
      syncPick();
      return showSelection();
    }
  }
  if (!brPick.has(p)) {
    brPick.clear(); brPick.add(p); brAnchor = p; brSel = p;
    syncPick();
    showSelection();
  } else {
    brSel = p;                    // група лишається — її можна потягнути разом
    syncPick();
  }
  dragCand = { x: ev.clientX, y: ev.clientY, path: p, group: brPick.size > 1 };
}

function rowUp(ev, it) {
  // Клік без перетягування по файлу з уже вибраної групи — лишити лише його.
  if (dragCand && dragCand.group && dragCand.path === it.path &&
      !(ev.ctrlKey || ev.shiftKey || ev.metaKey)) {
    brPick.clear(); brPick.add(it.path); brAnchor = it.path; brSel = it.path;
    syncPick();
    showSelection();
  }
  dragCand = null;
}

function showSelection() {
  if (brPick.size > 1) return renderMulti();
  const it = brSel && brEntry(brSel);
  if (it) showSide(it); else { brSelSig = null; sideEmpty(); }
}

// Вибране, що є на диску, — у порядку списку, а не кліків.
function pickedOnDisk() {
  return ((brDir && brDir.entries) || [])
    .filter(e => brPick.has(e.path) && e.on_disk).map(e => e.path);
}

async function copyPaths(paths) {
  try { toast(await api().copy_paths(paths), 4000); }
  catch (e) { fail(e); }
}

/* --- перетягування ------------------------------------------------------
   Один жест на все. На Windows тягнуться СПРАВЖНІ файли (як із Провідника):
   кинув у Blender — він їх відкриває чи чіпляє, кинув у Провідник —
   копіює, кинув на теку тут — APSVN переносить через svn move. Назовні
   файл лише копіюється, ніколи не забирається: див. desktop._drag_on_ui.
   Поза Windows тягнемо засобами сторінки — лише між теками. */
let nativeDrag = null;            // null — ще не знаємо; true — Windows
let dragging = null;              // { paths } — що тягнуть просто зараз
let dropTo = null;                // на яку теку кинули

document.addEventListener("mousemove", ev => {
  if (!dragCand || !(ev.buttons & 1) || nativeDrag !== true) return;
  if (Math.abs(ev.clientX - dragCand.x) + Math.abs(ev.clientY - dragCand.y) < 6) return;
  dragCand = null;
  const paths = pickedOnDisk();
  if (paths.length) nativeDragStart(paths);
});
document.addEventListener("mouseup", () => { dragCand = null; });

async function nativeDragStart(paths) {
  dragging = { paths: paths };
  dropTo = null;
  document.body.classList.add("dragging-files");
  let r = null;
  try { r = await api().drag_out(paths); } catch (e) { r = "error"; }
  document.body.classList.remove("dragging-files");
  clearDropMarks();
  if (r === "unsupported") { nativeDrag = false; if (brDir) renderDir(brDir); }
  finishDrag();
}

function pageDragStart(ev, it) {
  const paths = brPick.has(it.path) ? pickedOnDisk() : [it.path];
  dragging = { paths: paths };
  dropTo = null;
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.setData("text/plain", paths.join("\n"));
  document.body.classList.add("dragging-files");
}

function pageDragEnd() {
  document.body.classList.remove("dragging-files");
  clearDropMarks();
  if (dragging && dropTo === null) dragging = null;   // кинули в нікуди
}

function finishDrag() {
  const d = dragging, to = dropTo;
  dragging = null; dropTo = null;
  if (d && to !== null) moveInto(d.paths, to);
}

// Чи має сенс кинути сюди: не в саму себе, не в свою ж підтеку, і хоч
// щось справді має переїхати (не з цієї ж теки).
function canDropInto(folder) {
  if (!dragging) return false;
  let any = false;
  for (const p of dragging.paths) {
    if (folder === p || folder.startsWith(p + "/")) return false;
    if (parentOf(p) !== folder) any = true;
  }
  return any;
}

function clearDropMarks() {
  document.querySelectorAll(".drop-on").forEach(n => n.classList.remove("drop-on"));
}

function dropTarget(el, folder) {
  const over = ev => {
    if (!canDropInto(folder)) return;        // документ нижче відмовить сам
    ev.preventDefault();
    ev.stopPropagation();
    // Під час нативного перетягування дозволено лише «копію» (щоб Провідник
    // не забрав файл із копії), тож і тут кажемо «copy» — інакше кинути не
    // дадуть. Що саме станеться — перенос — пише підсвітка теки.
    ev.dataTransfer.dropEffect = nativeDrag ? "copy" : "move";
    if (!el.classList.contains("drop-on")) {
      clearDropMarks();
      el.classList.add("drop-on");
      el.dataset.drop = "move here";
    }
  };
  el.addEventListener("dragenter", over);
  el.addEventListener("dragover", over);
  el.addEventListener("dragleave", ev => {
    if (!el.contains(ev.relatedTarget)) el.classList.remove("drop-on");
  });
  el.addEventListener("drop", ev => {
    if (!canDropInto(folder)) return;
    ev.preventDefault();
    ev.stopPropagation();
    clearDropMarks();
    dropTo = folder;
    if (!nativeDrag) finishDrag();           // жест сторінки вже завершився
  });
}

// Кинуте туди, де приймати нічого — не відкривати файл у вікні замість
// APSVN. Без цього файл, кинутий з Провідника у вікно, підмінив би собою
// весь інтерфейс: вебвʼю просто відкриває кинуте.
document.addEventListener("dragover", ev => {
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "none";
});
document.addEventListener("drop", ev => ev.preventDefault());

/* Перенос у теку. Питаємо лише тоді, коли є що сказати: тека (їде все, що в
   ній), сцени, які посилаються на файл, чужа задача. Звичайний перенос файлу
   — одразу: у «Changes» його видно, і «↶ Move back» повертає як було. */
async function moveInto(paths, folder) {
  const dest = folder ? baseOf(folder) : ((st && st.name) || "the project root");
  const dirs = paths.filter(p => (brEntry(p) || {}).kind === "dir");
  const lines = [];
  if (dirs.length)
    lines.push(dirs.length === 1 ? "Everything inside the folder goes with it."
                                 : "Everything inside those folders goes with them.");
  const theirs = [];
  for (const p of paths) {
    const [people] = ownersOf(p);
    if (people.size && !people.has(me())) theirs.push(baseOf(p) + " — " + [...people].join(", "));
  }
  if (theirs.length)
    lines.push({ text: "Assigned to someone else: " + theirs.join("; ") +
                 " — they may be working on it right now.", warn: true });
  let ub = {};
  const files = paths.filter(p => !dirs.includes(p));
  if (files.length && srvOn()) {
    try { ub = await api().used_by_many(files); } catch (e) { ub = {}; }
  }
  const scenes = [...new Set(Object.values(ub).flat())];
  if (scenes.length) {
    lines.push({ text: "These scenes point at it and will open without it " +
                       "until they are pointed at the new place:", warn: true });
    for (const s of scenes.slice(0, 6)) lines.push({ text: s, mono: true });
    if (scenes.length > 6) lines.push("…and " + (scenes.length - 6) + " more");
  }
  if (lines.length) {
    lines.push("Nothing changes on the server until you submit it in “Changes”.");
    const a = await ask({
      title: "Move " + (paths.length === 1 ? "“" + baseOf(paths[0]) + "”"
                                           : paths.length + " items") +
             " to “" + dest + "”?",
      lines: lines,
      ok: "Move",
      danger: !!(scenes.length || theirs.length),
    });
    if (!a.ok) return;
  }
  await act("move_items", [paths, folder], "Moving…");
  // вміст обох тек і гілка дерева змінилися — пам'ять про них застаріла
  brCache.delete(folder);
  for (const p of paths) brCache.delete(p);
  delete treeKids[folder];
  if (treeOpen.has(folder)) {
    api().browse(folder).then(d => {
      brCache.set(d.path, d);
      treeKids[folder] = d.entries.filter(e => e.kind === "dir" && !e.link);
      renderTree();
    }).catch(() => {});
  }
  refreshDir();
}

/* --- контекстне меню ------------------------------------------------------ */
function ctxMenu(x, y, items) {
  const m = $("ctx");
  m._back = document.activeElement;
  m.innerHTML = "";
  for (const [label, fn, cls] of items) {
    if (!label) {
      const s = document.createElement("div");
      s.className = "menu-sep";
      m.append(s);
      continue;
    }
    const b = document.createElement("button");
    b.className = "menu-item" + (cls ? " " + cls : "");
    b.setAttribute("role", "menuitem");
    labelEl(b, label);
    b.onclick = ev => { ev.stopPropagation(); ctxClose(); fn(); };
    m.append(b);
  }
  m.classList.remove("hidden");
  // не вилазити за край вікна
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 8)) + "px";
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 8)) + "px";
  const first = m.querySelector(".menu-item");
  if (first) first.focus({ preventScroll: true });
}

function ctxClose() {
  const m = $("ctx");
  if (m.classList.contains("hidden")) return;
  m.classList.add("hidden");
  if (m._back && m._back.isConnected && m.contains(document.activeElement)) m._back.focus();
}

// Меню з клавіатури, як системні: стрілки водять по пунктах, Home/End — на
// край, Enter натискає (це кнопки), Escape закриває (обробники нижче).
// Раніше меню можна було лише клацати — з клавіатури туди не потрапити.
function menuKeys(m) {
  m.addEventListener("keydown", ev => {
    const items = [...m.querySelectorAll(".menu-item")].filter(b => b.offsetParent);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    let n = null;
    if (ev.key === "ArrowDown") n = i < 0 || i === items.length - 1 ? 0 : i + 1;
    else if (ev.key === "ArrowUp") n = i <= 0 ? items.length - 1 : i - 1;
    else if (ev.key === "Home") n = 0;
    else if (ev.key === "End") n = items.length - 1;
    if (n === null) return;
    ev.preventDefault();
    items[n].focus();
  });
}
menuKeys($("ctx"));
menuKeys($("menu"));

document.addEventListener("mousedown", ev => {
  if (!$("ctx").contains(ev.target)) ctxClose();
}, true);
document.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && !$("ctx").classList.contains("hidden")) {
    ev.stopPropagation();
    ctxClose();
  }
}, true);

function rowMenu(ev, it) {
  ev.preventDefault();
  if (!brPick.has(it.path)) {
    brPick.clear(); brPick.add(it.path); brAnchor = it.path; brSel = it.path;
    syncPick();
    showSelection();
  }
  const paths = [...brPick];
  const web = () => api().open_web("file", it.path).catch(e => fail(e));
  const items = [];
  if (paths.length > 1) {
    items.push(["📋 Copy " + paths.length + " paths", () => copyPaths(paths)]);
  } else if (it.kind === "dir") {
    const plain = !it.nested && !it.link;
    if (plain) items.push(["📂 Open", () => openDir(it.path)]);
    items.push(["🗂 Show in folder", () => api().reveal(it.path)]);
    items.push(["📋 Copy path", () => copyPaths([it.path])]);
    if (plain) {
      items.push(["", null]);
      items.push(["🔓 Lock everything inside", () => folderLock(it)]);
    }
    if (srvOn() && plain) items.push(["🌐 On the studio website", web]);
  } else {
    if (it.openable && it.on_disk)
      items.push([it.binary && !it.lock_mine && !it.lock_owner ? "🔓 Lock and open"
                                                               : "▶ Open", () => openIt(it)]);
    if (it.on_disk) {
      items.push(["🗂 Show in folder", () => api().reveal(it.path)]);
      items.push(["📋 Copy path", () => copyPaths([it.path])]);
      items.push(["🕘 History", () => openHistory(it.path)]);
    }
    if (it.lock_mine) {
      items.push(["", null]);
      items.push(["🔒 Release my lock", () => act("do_unlock", [[it.path]], "Releasing…")]);
    } else if (!it.lock_owner && it.on_disk && it.status !== "unversioned") {
      items.push(["", null]);
      items.push(["🔓 Lock", () => act("do_lock", [[it.path]], "Locking…")]);
    }
    if (srvOn()) items.push(["🌐 On the studio website", web]);
  }
  ctxMenu(ev.clientX, ev.clientY, items);
}

/* --- клавіатура: як у провіднику системи ---------------------------------- */
document.addEventListener("keydown", ev => {
  if (view !== "browse" || !$("modal").classList.contains("hidden")) return;
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (ev.altKey && ev.key === "ArrowLeft") { ev.preventDefault(); return goBack(); }
  if (ev.altKey && ev.key === "ArrowRight") { ev.preventDefault(); return goFwd(); }
  if ((ev.altKey && ev.key === "ArrowUp") || ev.key === "Backspace") {
    ev.preventDefault();
    return goUp();
  }
  if (!brDir) return;
  const order = brDir.entries;
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    if (!order.length) return;
    let i = order.findIndex(x => x.path === brSel);
    i = i < 0 ? 0 : ev.key === "ArrowDown" ? Math.min(order.length - 1, i + 1)
                                           : Math.max(0, i - 1);
    const it = order[i];
    if (ev.shiftKey && brAnchor) {
      const a = order.findIndex(x => x.path === brAnchor);
      brPick.clear();
      for (let k = Math.min(a, i); k <= Math.max(a, i); k++) brPick.add(order[k].path);
    } else {
      brPick.clear(); brPick.add(it.path); brAnchor = it.path;
    }
    brSel = it.path;
    syncPick();
    showSelection();
    const node = [...$("br-list").children].find(n => n.dataset.k === "e:" + it.path);
    if (node) node.scrollIntoView({ block: "nearest" });
    return;
  }
  if (ev.key === "Enter") {
    const it = brSel && brEntry(brSel);
    if (!it) return;
    ev.preventDefault();
    if (it.kind === "dir") { if (!it.nested && !it.link) openDir(it.path); }
    else if (it.openable && it.on_disk) openIt(it);
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "c") {
    const paths = pickedOnDisk();
    if (paths.length) { ev.preventDefault(); copyPaths(paths); }
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
    ev.preventDefault();
    brPick.clear();
    order.forEach(x => brPick.add(x.path));
    syncPick();
    showSelection();
  }
});

/* Головна дія бінарника — «зайняти й відкрити». Порядок не косметичний:
   якщо відкрити спершу, а зайняти потім, людина попрацює в файлі, у який
   не має права писати, і зданий чужий день зникне при першому ж збереженні. */
async function openIt(it, after) {
  // Що оновити потім: у провіднику — поточну теку, у задачах — задачу.
  after = after || (() => openDir(brPath));
  // Сцена відкривається у версії Blender'а студії. Немає її — кажемо ДО лока,
  // а не займаємо файл, який потім нічим відкрити.
  if (/\.blend$/i.test(it.path || it.name || "")) {
    let b = null;
    try { b = await api().blender_check(); } catch (e) { b = null; }
    if (b && b.missing) return blenderMissing(b, () => openIt(it, after));
  }
  const free = it.binary && !it.lock_mine && !it.lock_owner;
  if (free && pref("lock_open_silent")) {     // людина попросила не питати
    return act("open_file", [it.path, true], "Locking and opening…")
      .then(after);
  }
  if (free) {
    const a = await ask({
      title: "Lock “" + it.name + "” before opening?",
      lines: ["Until you lock it, the file is read-only and Blender will not " +
              "let you save over it.",
              "Locking it makes it yours — your colleagues will see that you " +
              "are working on it."],
      ok: "Lock and open",
      alt: "Open read-only",
      remember: "Always lock when I open — stop asking",
    });
    if (a.remember && (a.ok || a.alt))
      api().set_pref("lock_open_silent", a.ok).catch(() => {});
    if (a.ok) {
      return act("open_file", [it.path, true], "Locking and opening…")
        .then(after);
    }
    if (!a.alt) return;
  }
  if (it.binary && it.lock_owner && !it.lock_mine) {
    const a = await ask({
      title: "“" + it.name + "” is locked by " + it.lock_owner,
      lines: ["You can look at it, but Blender will not let you save."],
      ok: "Open read-only",
    });
    if (!a.ok) return;
  }
  act("open_file", [it.path, false], "Opening…");
}

async function blenderMissing(b, retry) {
  const where = "Install it — or, if you keep Blender somewhere else (a portable " +
                "copy), show APSVN where it is.";
  const a = await ask({
    title: b.version ? (b.pinned ? "This project works in Blender "
                                 : "The studio works in Blender ") + b.version
                     : "There is no Blender to open it with",
    lines: b.version
      ? ["It is not installed on this computer, and APSVN does not open the " +
         "scene in another version: a file saved in a different Blender can " +
         "lose things.", where]
      : ["Nothing on this computer opens .blend files, and APSVN found no " +
         "Blender installed.", where],
    ok: "Show where it is…",
    alt: b.version ? "Download Blender " + b.version : "Download Blender",
  });
  if (a.ok) { if (await chooseBlender()) return retry(); }
  else if (a.alt) api().blender_download().catch(e => fail(e));
}

async function chooseBlender() {
  try {
    const r = await api().choose_blender();
    if (r) toast(r, 6000);
    return !!r;
  } catch (e) { fail(e); return false; }
}

// ⚙ → «Blender…»: яка версія в студії, чим відкриється тут, що встановлено.
async function blenderDialog() {
  let b;
  try { b = await api().blender_info(); } catch (e) { return fail(e); }
  const sys = b.windows ? "Windows" : "the system";
  const opens = b.exe ? b.exe
    : b.missing ? "nothing — Blender " + (b.version || "") + " is not installed here"
    : (b.system || "whatever " + sys + " chooses");
  const lines = b.pinned
    ? ["This project has its own Blender version, and every .blend in it opens " +
       "in that version, whatever this computer's default is. It is set in the " +
       "project's settings on the studio server."]
    : b.version
    ? ["Every .blend opens in the studio's version, whatever this computer's " +
       "default is. The version is set on the studio server."]
    : ["The studio has not chosen a Blender version, so .blend files open in " +
       "whatever " + sys + " uses by default. The version is set on the studio " +
       "server" + (b.admin_page ? ", on its admin page." : " by its administrator.")];
  const facts = [];
  if (b.pinned) facts.push(["This project", "Blender " + b.version + " (its own)"]);
  facts.push(["Studio version", b.studio ? "Blender " + b.studio
              : b.pinned ? "—" : b.version ? "Blender " + b.version : "not set"]);
  facts.push(["Opens with", opens],
             ["Installed here", b.installed.length ? b.installed.join(", ") : "none found"]);
  const a = await ask({
    title: "Blender for .blend files",
    facts: facts,
    factsFirst: true,
    lines: lines,
    ok: "OK", noCancel: true,
    alt: "Show where Blender is…",
  });
  if (a.alt && await chooseBlender()) blenderDialog();
}

// Бічна панель для одного файлу. «Reading…» — лише коли вибрали ІНШИЙ файл:
// оновлення того самого (лок узяли) не має спершу стирати панель.
async function showSide(it) {
  brSel = it.path;
  brSelSig = JSON.stringify(it);
  if (it.kind === "dir") return renderFolderSide(it);
  const side = $("br-side");
  if (side.dataset.path !== it.path)
    side.innerHTML = "<div class='br-empty'>Reading…</div>";
  side.dataset.path = it.path;
  let d = null;
  if (it.on_disk) {
    try { d = await api().file_details(it.path); } catch (e) { d = null; }
  }
  if (brSel !== it.path || brPick.size > 1) return;   // людина вже вибрала інше
  renderSide(it, d);
}

function sideEmpty() {
  const side = $("br-side");
  side.dataset.path = "";
  side.innerHTML = "<div class='br-empty'>Pick a file to see it here</div>";
}

function dragHint() {
  return nativeDrag === true
    ? "Drag onto a folder to move it — or into Blender or Explorer to use a copy of it."
    : "Drag onto a folder to move it.";
}

// /templates у корені проєкту — стартові файли шотів (сервер, фаза 4).
const isTemplates = p => !!(srvInfo && srvInfo.templates != null &&
                            p === srvInfo.templates);
const underTemplates = p => !!(srvInfo && srvInfo.templates != null &&
  (srvInfo.templates === "" || p === srvInfo.templates ||
   p.startsWith(srvInfo.templates + "/")));

function renderFolderSide(it) {
  const side = $("br-side");
  side.innerHTML = "";
  side.dataset.path = it.path;
  const plain = !it.nested && !it.link;
  const big = document.createElement("div");
  big.className = "br-bigico"; big.append(ico(it.nested ? "cube" : it.link ? "link" : "folder"));
  const nm = document.createElement("div");
  nm.className = "br-name"; nm.textContent = it.name;
  side.append(big, nm);
  const facts = [];
  if (it.nested) facts.push("a separate project inside this one");
  if (it.link) facts.push("a shortcut, not a real folder of the project");
  if (it.new_inside) facts.push("somebody submitted something in here");
  if (it.mine_inside) facts.push("you have unsubmitted work in here");
  if (it.status === "unversioned") facts.push("new — not in the project yet");
  if (it.moved_from) facts.push("moved here from " + (parentOf(it.moved_from) || "the project root"));
  if (isTemplates(it.path))
    facts.push("studio templates: new shots start from these files — the server " +
               "copies them when a supervisor creates shots. Change one and every " +
               "shot made after that starts from your version.");
  for (const f of facts) side.append(dimLine(f));
  if (plain) side.append(mini("📂 Open", "", () => openDir(it.path)));
  side.append(mini("🗂 Show in folder", "", () => api().reveal(it.path)));
  side.append(mini("📋 Copy path", "", () => copyPaths([it.path])));
  if (plain) side.append(mini("🔓 Lock everything inside", "", () => folderLock(it)));
  if (srvOn() && plain)
    side.append(mini("🌐 On the studio website", "", () =>
      api().open_web("file", it.path).catch(e => fail(e))));
  if (plain) side.append(dimLine(dragHint()));
}

function renderMulti() {
  const side = $("br-side");
  side.innerHTML = "";
  side.dataset.path = "";
  brSelSig = null;
  const picked = ((brDir && brDir.entries) || []).filter(e => brPick.has(e.path));
  const nm = document.createElement("div");
  nm.className = "br-name";
  nm.textContent = picked.length + " items selected";
  side.append(nm);
  for (const e of picked.slice(0, 10)) {
    const r = document.createElement("div");
    r.className = "side-l mono-l";
    r.textContent = (e.kind === "dir" ? "📁 " : "") + e.name;
    side.append(r);
  }
  if (picked.length > 10) side.append(dimLine("…and " + (picked.length - 10) + " more"));
  const bytes = picked.reduce((a, e) => a + (e.size || 0), 0);
  if (bytes) side.append(dimLine(fmtSize(bytes) + " in files"));
  side.append(mini("📋 Copy " + picked.length + " paths", "",
                   () => copyPaths(pickedOnDisk())));
  side.append(dimLine(dragHint().replace("move it", "move them")
                                .replace("a copy of it", "copies of them")));
}

async function renderSide(it, d) {
  const side = $("br-side");
  side.innerHTML = "";
  if (d && d.preview) {
    const img = document.createElement("img");
    img.className = "br-thumb"; img.src = d.preview; img.alt = "";
    side.append(img);
  }
  const nm = document.createElement("div");
  nm.className = "br-name"; nm.textContent = it.name;
  side.append(nm);

  const fact = (k, v) => {
    if (v == null || v === "") return;
    const r = document.createElement("div");
    r.className = "br-fact";
    const a = document.createElement("span"); a.textContent = k;
    const b = document.createElement("b"); b.textContent = v;
    r.append(a, b); side.append(r);
  };
  fact("size", it.size == null ? "" : fmtSize(it.size));
  fact("changed", it.mtime);
  fact("state", it.status_text || (it.on_disk ? "unchanged" : "not downloaded yet"));
  if (it.lock_owner) fact("locked by", it.lock_mine ? "you" : it.lock_owner);
  if (d && !d.writable) fact("on disk", "read-only until locked");

  if (it.on_disk) {
    if (it.openable) {
      side.append(mini(it.binary && !it.lock_mine ? "🔓 Lock and open" : "▶ Open",
                       "", () => openIt(it)));
    }
    side.append(mini("📂 Show in folder", "", () => api().reveal(it.path)));
    side.append(mini("📋 Copy path", "", () => copyPaths([it.path])));
    side.append(mini("🕘 History", "", () => openHistory(it.path)));
    side.append(dimLine(dragHint()));
  }
  if (!srvOn()) return;

  // --- те, що знає сервер студії ------------------------------------------
  // Картинка: для файлу, якого ще нема на диску, своєї немає — беремо ту,
  // що сервер уже витяг. Місце — те саме, згори панелі.
  if (!(d && d.preview) && PREVIEWABLE.test(it.name)) {
    const key = it.path + "@";
    const put = uri => {
      if (!uri || brSel !== it.path || side.querySelector(".br-thumb")) return;
      const img = document.createElement("img");
      img.className = "br-thumb"; img.src = uri; img.alt = "";
      img.title = "the picture from the server — the newest submitted version";
      side.prepend(img);
    };
    if (THUMBS.has(key)) put(THUMBS.get(key));
    else api().previews([{ path: it.path, rev: null }]).then(r => {
      THUMBS.set(key, r[key] || null); put(r[key]);
    }).catch(() => {});
  }

  const ts = levelTasks(it.path);
  if (ts.length) {
    const sec = sideSection(side, "Task");
    for (const t of ts.slice(0, 3)) sec.append(taskLine(t));
  }

  side.append(mini("🌐 On the studio website", "", () =>
    api().open_web("file", it.path).catch(e => fail(e))));

  if (it.kind === "file" && (/\.blend$/i.test(it.name) || USABLE.test(it.name))) {
    const wait = sideSection(side, "Links");
    wait.append(dimLine("asking the server…"));
    let l = null;
    try { l = await api().file_links(it.path); } catch (e) { l = null; }
    if (brSel !== it.path) return;
    wait.parentNode.remove();
    if (l && l.ok) renderLinks(side, l);
  }
}

/* --- що сцена тягне за собою і хто використовує файл -------------------- */
const LINK_WORD = {
  missing: ["missing", "the path points into the project, but there is no such file"],
  case: ["letter case", "works on Windows, breaks on the Linux render farm"],
  absolute: ["absolute path", "points into the project by a full path — works only on the author’s machine"],
  outside: ["outside the project", "a relative path that leads out of the project"],
};

function sideSection(side, title) {
  const wrap = document.createElement("div");
  wrap.className = "side-sec";
  const h = document.createElement("div");
  h.className = "side-h"; h.textContent = title;
  const body = document.createElement("div");
  body.className = "side-b";
  wrap.append(h, body);
  side.append(wrap);
  return body;
}

function dimLine(text, title) {
  const d = document.createElement("div");
  d.className = "side-l dim-l"; d.textContent = text;
  if (title) d.title = title;
  return d;
}

function renderLinks(side, l) {
  const dp = l.deps;
  if (dp) {
    const sec = sideSection(side, "Uses");
    if (dp.state === "pending") {
      sec.append(dimLine("the server has not read this scene yet — try again in a minute"));
    } else if (dp.state !== "ok") {
      sec.append(dimLine("could not read what it uses", dp.note || ""));
    } else {
      const c = dp.counts || {};
      const parts = [];
      if (dp.uses) parts.push(dp.uses + (dp.uses === 1 ? " file" : " files") + " of the project");
      if (c.external) parts.push(c.external + " from shared storage");
      if (c.packed) parts.push(c.packed + " packed inside");
      sec.append(dimLine(parts.length ? parts.join(" · ") : "nothing — the scene is self-contained",
        c.external ? "“from shared storage” — full paths outside SVN (X:\\…), read live " +
                     "from the NAS. That is how the studio does it, not a mistake." : ""));
      // Які саме файли проєкту — поіменно; клік показує файл у провіднику.
      const rows = dp.files || [];
      if (rows.length) {
        const list = document.createElement("div");
        list.className = "uses";
        const draw = n => {
          list.innerHTML = "";
          for (const f of rows.slice(0, n)) list.append(useRow(f));
          if (rows.length > n) {
            const more = mini("Show all " + rows.length, "", () => draw(rows.length));
            more.classList.add("uses-more");
            list.append(more);
          }
        };
        draw(12);
        sec.append(list);
      }
      if (dp.newer_n) {
        const w = document.createElement("div");
        w.className = "side-l warn-l";
        w.textContent = (dp.newer_n === 1 ? "1 file it uses is" : dp.newer_n + " files it uses are") +
          " newer on the server — click “Get latest” before opening";
        w.title = dp.newer.join("\n");
        sec.append(w);
      }
      for (const p of dp.problems || []) {
        const [word, why] = LINK_WORD[p.state] || [p.state, ""];
        const r = document.createElement("div");
        r.className = "side-l bad-l";
        labelEl(r, "⚠ " + p.name + " — " + word);
        r.title = why + "\n" + p.raw;
        sec.append(r);
      }
    }
  }
  const ub = l.used_by;
  if (ub && !ub.error) {
    const sec = sideSection(side, "Used by");
    if (!ub.n) {
      sec.append(dimLine(ub.complete ? "no scene uses this file"
        : "no scene so far — the server is still reading the project"));
    } else {
      for (const u of ub.users.slice(0, 8)) {
        const r = document.createElement("div");
        r.className = "side-l mono-l"; r.textContent = u; r.title = u;
        if (!u.startsWith("/")) {                 // у копії — можна показати
          r.classList.add("link-l");
          r.title = u + "\nClick to show it in the Explorer";
          r.onclick = () => goExplore(u, false);
        }
        sec.append(r);
      }
      if (ub.n > 8) sec.append(dimLine("…and " + (ub.n - 8) + " more"));
      sec.append(dimLine("renaming or deleting this file breaks them"));
    }
  }
}

// Типи посилань сцени — як їх називає сервер (blenddeps.WANT).
const KIND_WORD = { library: "linked scene", image: "image", sound: "sound",
                    font: "font", clip: "movie clip", cache: "cache", volume: "volume" };

// Рядок «що сцена використовує»: ім'я, тека, через що, свіжість.
function useRow(f) {
  const r = document.createElement("div");
  r.className = "use-r" + (f.on_disk ? "" : " ghost-row");
  r.append(iconEl("fico", f.path, false, f.kind === "library" ? "🧩" : "📄"));
  const i = f.path.lastIndexOf("/");
  const t = document.createElement("div");
  t.className = "use-t";
  const nm = document.createElement("div");
  nm.className = "use-n"; nm.textContent = f.path.slice(i + 1);
  const sub = document.createElement("div");
  sub.className = "use-s";
  sub.textContent = [i > 0 ? f.path.slice(0, i) : "project root"]
    .concat(f.via ? ["through " + baseOf(f.via)] : []).join(" · ");
  // свіжість — рядком під іменем, а не «пігулкою» праворуч: панель вузька,
  // і пігулка з'їдала саме ім'я файлу
  const fresh = f.newer ? "newer on the server" : !f.on_disk ? "not downloaded yet" : "";
  if (fresh) {
    const w = document.createElement("div");
    w.className = "use-w"; w.textContent = fresh;
    t.append(nm, sub, w);
  } else t.append(nm, sub);
  r.append(t);
  r.title = f.path + " — " + (KIND_WORD[f.kind] || f.kind || "file") +
    (f.via ? "\nlinked through " + f.via : "") + "\nClick to show it in the Explorer";
  r.onclick = () => goExplore(f.path, false);
  return r;
}

/* Зайняти цілу теку. Subversion лока на теку не має взагалі, тож це означає
   «зайняти кожен файл усередині». Тому в діалозі стоять справжні числа —
   скільки файлів, скільки вже наші, скільки тримає хтось інший. */
async function folderLock(it) {
  let s;
  busy(true, "Counting files…");
  try {
    s = await api().folder_stats(it.path);
  } catch (e) {
    busy(false);
    return toast(clean(e), 8000);
  }
  busy(false);
  if (!s.total) return toast("There is nothing to lock in this folder.");

  if (s.mine && s.mine === s.total - s.others_n) {
    const a = await ask({
      title: "Release “" + it.name + "”?",
      lines: ["You already hold every file you can in this folder."],
      facts: [["Locked by you", String(s.mine)]],
      ok: "Release them all",
    });
    if (a.ok)
      act("unlock_folder", [it.path], "Releasing the folder…")
        .then(() => openDir(brPath));
    return;
  }

  const facts = [["Files in this folder", String(s.total)]];
  if (s.mine) facts.push(["Already yours", String(s.mine)]);
  if (s.others_n)
    facts.push(["Held by somebody else",
                s.others_n + " (" + s.others.join(", ") + ") — skipped"]);
  const a = await ask({
    title: "Lock everything in “" + it.name + "”?",
    facts: facts,
    lines: ["Subversion cannot lock a folder itself, so APSVN locks each file " +
            "inside it, subfolders included.",
            "Your colleagues will not be able to edit them until you release " +
            "them."],
    ok: "Lock the folder",
  });
  if (!a.ok) return;
  act("lock_folder", [it.path], "Locking the folder…").then(() => openDir(brPath));
}

/* --- видалені файли ---------------------------------------------------- */

/* --- дії -------------------------------------------------------------- */

// after — що оновити потім (типово — стан і поточний вигляд).
async function act(method, args, text, after) {
  busy(true, text);
  let failed = null;
  try {
    const r = await api()[method].apply(null, args || []);
    if (typeof r === "string") toast(r, 8000);
  } catch (e) {
    failed = e;
  }
  busy(false);
  if (failed) fail(failed);           // вікно відмови — вже без «Working…» під ним
  await (after || refresh)();
}

/* «Get latest» — і після нього ВСЕ. Раніше оновлювались лише список змін і
   поточна тека провідника; історія проєкту, інші розгорнуті гілки дерева,
   задачі, картинки найновіших версій і відкрита історія файлу показували
   стан ДО оновлення, доки людина сама кудись не клацне. */
function getLatest(text) {
  return act("do_update", [], text || "Getting the latest from the server…",
             refreshEverything);
}

async function refreshEverything() {
  lastFilesSig = null;               // список змін — наново, навіть якщо дані ті самі
  await refresh();                   // стан, шапка, поточна тека провідника
  if (!st || !st.configured || st.broken) return;
  // Картинка «найновішої версії» (ключ без ревізії) після оновлення вже
  // інша; картинки конкретних ревізій не змінюються ніколи — їх лишаємо.
  for (const k of [...THUMBS.keys()]) if (k.endsWith("@")) THUMBS.delete(k);
  // Провідник: усе, що пам'яталося про теки, — з до оновлення.
  brCache.clear();
  const jobs = [refreshTreeBranches()];
  // Що каже сервер (версія Blender'а студії й проєкту тощо) бекенд пам'ятає
  // 10 хвилин. Натиснуте «Get latest» чи «Server» — це «хочу свіже зараз»:
  // інакше щойно задана в панелі версія Blender'а доїхала б аж за 10 хвилин.
  jobs.push(api().server_status(true)
    .then(s => { if (s && s.ok) srvInfo = s; return loadLook(true); }).catch(() => {}));
  if (brDir && view !== "browse") jobs.push(openDir(brPath, { history: true }));
  if (view === "log") jobs.push(loadLog(true));
  if (view === "file" && hist) jobs.push(openHistory(hist.path));
  if (tasksOn()) {
    jobs.push(loadTasks(true).then(() => {
      if (view === "tasks" && taskSel) openTask(taskSel);
    }));
  }
  await Promise.all(jobs);
}

// Розгорнуті гілки дерева — наново, на місці: поки не приїде свіже, лишається
// старе (а не «reading…» на кожній гілці). Теку, що зникла з оновленням,
// дерево згортає.
async function refreshTreeBranches() {
  const open = [...treeOpen].filter(p => p !== brPath && treeKids[p]);
  await Promise.all(open.map(async p => {
    try {
      const d = await api().browse(p);
      brCache.set(d.path, d);
      treeKids[p] = d.entries.filter(e => e.kind === "dir" && !e.link);
    } catch (e) {
      treeOpen.delete(p);
      delete treeKids[p];
    }
  }));
  if (brDir) renderTree();
}

// Людина має бачити, ЩО саме зараз приїде: «оновитись» усліпу над текою,
// де лежить твій півдня роботи, страшно всім, хто вже обпікався.
const INCOMING_WORD = { added: "new", modified: "updated", deleted: "removed",
                        replaced: "replaced" };

$("b-update").onclick = async () => {
  const list = (st && st.incoming) || [];
  if (!list.length || pref("update_silent")) {
    // Нічого не приїде (або людина вже попросила не питати) — просто тягнемо.
    // Оновлення на порожньому не забороняємо: це ще й починка копії після збою.
    return getLatest();
  }
  const facts = list.slice(0, 12).map(
    x => [x.path, INCOMING_WORD[x.kind] || x.kind]);
  if (list.length > facts.length)
    facts.push(["…and " + (list.length - facts.length) + " more", ""]);
  const a = await ask({
    title: list.length === 1 ? "1 file will come down"
                             : list.length + " files will come down",
    lines: ["Your own edits are not touched — only what changed on the " +
            "server is downloaded."],
    facts: facts,
    ok: "Get latest",
    remember: "Just get it — stop showing me this list",
  });
  if (a.ok && a.remember) api().set_pref("update_silent", true).catch(() => {});
  if (a.ok) getLatest();
};
/* --- меню рідкісних дій -------------------------------------------------
   Кнопки лишились ті самі й з тими самими id, тож їхні обробники нижче не
   змінювались — переїхала тільки розмітка. Меню закривається від кліку
   будь-де й від Escape: інакше воно лишалося б висіти над панеллю після
   того, як людина передумала. */
function menuOpen(on) {
  const m = $("menu");
  const show = on === undefined ? m.classList.contains("hidden") : on;
  m.classList.toggle("hidden", !show);
  $("b-menu").classList.toggle("on", show);
  $("b-menu").setAttribute("aria-expanded", show ? "true" : "false");
  if (show) {
    $("menu-name").textContent =
      ((st && st.name) || "") + ((st && st.version) ? "  ·  APSVN " + st.version : "");
    const first = m.querySelector(".menu-item");
    if (first) first.focus({ preventScroll: true });
  } else if (m.contains(document.activeElement)) {
    $("b-menu").focus();               // закрили з клавіатури — назад на кнопку
  }
}

$("b-menu").onclick = e => { e.stopPropagation(); menuOpen(); };

/* --- оновлення самої програми ------------------------------------------
   Перевіряємо раз при старті й мовчимо, якщо все свіже: програма, яка щоразу
   нагадує про себе, дратує швидше, ніж стара версія. */
let upInfo = null;

function showUpdateState() {
  const has = !!(upInfo && upInfo.newer);
  labelEl($("b-update-app"), has
    ? "\u2b06 Update to " + upInfo.want : "\u2b06 Check for updates");
  $("b-menu").classList.toggle("has-news", has);
}

async function checkUpdate(quiet) {
  try { upInfo = await api().check_update(); }
  catch (e) { upInfo = null; }
  showUpdateState();
  if (quiet) return;

  if (!upInfo || upInfo.state === "offline" || upInfo.state === "error")
    return toast("Could not reach the update server \u2014 check your internet");
  if (upInfo.state === "none")
    return toast("No releases published yet");
  if (!upInfo.newer)
    return toast("You have the newest version (" + upInfo.have + ")");

  const lines = ["You have " + upInfo.have + ", the newest is " +
                 upInfo.want + "."];
  if (upInfo.notes) lines.push(upInfo.notes);
  lines.push("APSVN will close and open again by itself. Your projects, " +
             "passwords and files are not touched \u2014 only the program.");
  const a = await ask({
    title: "Update to " + upInfo.want + "?",
    lines: lines,
    facts: upInfo.size
      ? [["download", (upInfo.size / 1048576).toFixed(1) + " MB"]] : [],
    ok: "Update now", alt: "Open the release page",
  });
  if (a.alt) return api().open_link(upInfo.url);
  if (!a.ok) return;

  busy(true, "Downloading the update\u2026");
  try {
    const msg = await api().do_update_app();
    busy(false);
    await ask({ title: "Ready", lines: [msg], ok: "Close and update" });
    api().finish_update();
  } catch (e) {
    busy(false);
    toast(clean(e), 9000);
  }
}

$("b-update-app").onclick = () => { menuOpen(false); checkUpdate(false); };
$("b-blender").onclick = () => { menuOpen(false); blenderDialog(); };
$("b-local").onclick = () => { menuOpen(false); openLocalOnly(); };
$("lo-back").onclick = () => { showView("files"); renderFiles(); };
$("lo-again").onclick = () => openLocalOnly();

/* --- «Not on the server»: усе в теці проєкту, чого немає на сервері ------
   Changes навмисно ховає мотлох (резервні копії Blender, тимчасове) й
   ігнороване, а нові теки показує одним рядком. Тут — усе, з розмірами,
   найважче зверху: щоб знайти, що займає місце і що існує лише на цьому
   комп'ютері. Мотлох можна прибрати в Кошик — нове не чіпаємо ніколи. */
const LOCAL_GROUP = {
  new: ["New — not submitted yet",
        "These exist only on this computer until you submit them from Changes."],
  backups: ["Blender backups (.blend1, .blend2…)",
            "Blender keeps the previous save next to the scene — older copies, " +
            "each the full size of the scene."],
  temp: ["Temporary and system files",
         "Leftovers from saving and from svn, Windows thumbnails, Mac service " +
         "files (._*, __MACOSX). Leftovers of an open conflict and desktop.ini " +
         "stay — they are still needed."],
  ignored: ["Ignored by the project's svn rules",
            "The project's rules keep these out of every submit."],
  nested: ["Other projects inside this folder",
           "Separate svn copies — they are not part of this project."],
};

async function openLocalOnly() {
  showView("local");
  $("lo-title").textContent = "Not on the server";
  $("lo-rows").innerHTML = "<div class='empty'>Looking through the project folder…</div>";
  let d;
  try { d = await api().local_only(); }
  catch (e) {
    $("lo-rows").innerHTML = "";
    $("lo-rows").append(Object.assign(document.createElement("div"),
                        { className: "empty", textContent: clean(e) }));
    return;
  }
  if (view !== "local") return;               // поки шукали, людина пішла
  renderLocalOnly(d);
}

function renderLocalOnly(d) {
  $("lo-title").textContent = d.files
    ? "Not on the server — " + fmtSize(d.bytes) + " in " + d.files +
      (d.files === 1 ? " file" : " files") + (d.cut ? " (and more)" : "")
    : "Not on the server — nothing";
  const box = $("lo-rows"); box.innerHTML = "";
  for (const g of d.groups) {
    const [title, hint] = LOCAL_GROUP[g.id];
    const sec = document.createElement("div"); sec.className = "lo-g";
    const h = document.createElement("div"); h.className = "lo-gh";
    const t = document.createElement("span"); t.className = "lo-gt"; t.textContent = title;
    const s = document.createElement("span"); s.className = "lo-gs";
    s.textContent = g.id === "nested"
      ? (g.rows.length ? g.rows.length + (g.rows.length === 1 ? " folder" : " folders") : "—")
      : g.files ? fmtSize(g.bytes) + " · " + g.files + (g.files === 1 ? " file" : " files")
                : "—";
    h.append(t, s);
    if (g.recyclable)
      h.append(mini("Move to " + trashName() + "…", "warn", () => recycleJunk(g, title)));
    sec.append(h);
    if (g.rows.length) {
      const p = document.createElement("div"); p.className = "lo-hint"; p.textContent = hint;
      sec.append(p);
    }
    for (const r of g.rows) sec.append(localRow(r, g.id));
    if (g.more) {
      const m = document.createElement("div"); m.className = "lo-more";
      m.textContent = "…and " + g.more + " more — the heaviest are on top";
      sec.append(m);
    }
    box.append(sec);
  }
}

function localRow(r, gid) {
  const row = document.createElement("div"); row.className = "lo-r";
  const p = document.createElement("div"); p.className = "lo-p";
  const path = r.path.replace(/\/$/, "");
  const cut = path.lastIndexOf("/");
  if (cut > 0) {
    const dir = document.createElement("span"); dir.className = "lo-d";
    dir.textContent = path.slice(0, cut + 1);
    p.append(dir);
  }
  p.append(path.slice(cut + 1) + (r.kind === "dir" ? "/" : ""));
  p.title = r.path;
  row.append(p);
  if (r.kind === "dir" && r.files)
    row.append(Object.assign(document.createElement("span"),
               { className: "lo-n", textContent: r.files + (r.files === 1 ? " file" : " files") }));
  if (r.recyclable === false)
    row.append(Object.assign(document.createElement("span"),
               { className: "lo-keep", textContent: "stays" }));
  row.append(Object.assign(document.createElement("span"),
             { className: "lo-sz", textContent: r.bytes == null ? "" : fmtSize(r.bytes) }));
  row.append(Object.assign(document.createElement("span"),
             { className: "lo-when", textContent: agoEpoch(r.mtime) }));
  const b = mini("📂", "", () => api().reveal(path));
  b.title = "show in " + (navigator.platform.startsWith("Mac") ? "Finder" : "Explorer");
  row.append(b);
  return row;
}

// Як зветься Кошик у системі художника: «Recycle Bin» на Windows, «Trash» на
// маку. Назву дає Python (desktop.TRASH через state), щоб повідомлення з
// app.py і тексти тут не розійшлися. Поки стану ще немає — за платформою.
function trashName() {
  return (st && st.trash) ||
    (navigator.platform.startsWith("Mac") ? "Trash" : "Recycle Bin");
}

async function recycleJunk(g, title) {
  const T = trashName();
  const a = await ask({
    title: "Move " + g.recyclable + (g.recyclable === 1 ? " file" : " files") +
           " to the " + T + "?",
    lines: [
      title + ".",
      g.id === "backups"
        ? "These are older copies of your scenes that Blender made on saving. " +
          "The scenes themselves are not touched."
        : "Nothing that belongs to the project is touched.",
      "They go to the " + T + ", so you can still get them back until it " +
      "is emptied. " +
      // Друге речення — про різну поведінку систем, а не лише різне слово.
      // Windows там, де Кошика немає, питає перед стиранням; macOS у такому
      // разі файл просто не чіпає (desktop.to_recycle_bin), і так і кажемо.
      (T === "Recycle Bin"
        ? "If a drive has no Recycle Bin, Windows asks first."
        : "Anything that cannot go there stays where it is."),
    ],
    facts: [["Files", String(g.recyclable)], ["Frees up", fmtSize(g.recyclable_bytes)]],
    ok: "Move to " + T,
  });
  if (!a.ok) return;
  act("recycle_junk", [g.id], "Moving to the " + T + "…", openLocalOnly);
}
for (const id of ["b-fix", "b-server", "b-forget", "b-update-app"])
  $(id).addEventListener("click", () => menuOpen(false));
// клік по самому меню не має його закривати — інакше пункт не встигне спрацювати
$("menu").onclick = e => e.stopPropagation();
document.addEventListener("click", () => menuOpen(false));
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !$("menu").classList.contains("hidden")) {
    e.stopPropagation();          // Escape тут закриває меню, а не модалку
    menuOpen(false);
  }
}, true);

$("b-open").onclick = () => api().open_folder();
$("b-rescue").onclick = () => api().open_rescue();
$("b-remote").onclick = async () => {
  busy(true, "Checking with the server…");
  try { await refreshEverything(); } finally { busy(false); }
};
$("b-fix").onclick = () => {
  if (st && st.rolled_back) return repairRollback();
  ask({
    title: "Repair the project?",
    lines: ["Use this if APSVN was closed in the middle of a transfer and now " +
            "says the project is busy.",
            "Your files are not touched."],
    ok: "Repair",
  }).then(a => { if (a.ok) act("do_cleanup", [], "Repairing…"); });
};
$("fh-back").onclick = () => { showView("files"); renderFiles(); };

$("b-commit").onclick = async () => {
  const msg = $("c-msg").value.trim();
  if (!selected.size) return toast("Tick what you want to submit");
  if (!msg) return toast("Write a short note about what you did — your team will see it in the history");

  // Шаблони — стартова точка кожного майбутнього шоту. Змінити їх можна, але
  // людина має розуміти, що змінює не свій файл, а початок чужих.
  const tpl = [...selected].filter(underTemplates);
  if (tpl.length) {
    const a = await ask({
      title: "You are changing the studio templates",
      factsFirst: true,
      facts: tpl.slice(0, 8).map(p => [p, ""]),
      lines: ["New shots start from these files: the server copies them when " +
              "shots are created.",
              "What you submit becomes the start of every shot made after it. " +
              "Shots that already exist are not touched."],
      ok: "Submit them",
    });
    if (!a.ok) return;
  }

  // Видалення текстури чи бібліотеки ламає сцени, що на неї посилаються, — і
  // ламає мовчки: колега відкриє сцену без неї аж завтра. Сервер знає, хто
  // що використовує, тож питаємо ДО здачі. Немає сервера — не питаємо.
  const byPath = new Map(((st && st.files) || []).map(f => [f.path, f]));
  const gone = [...selected].filter(p => {
    const f = byPath.get(p);
    return f && (f.status === "missing" || f.status === "deleted");
  });
  if (gone.length && srvOn()) {
    let ub = {};
    busy(true, "Checking what uses these files…");
    try { ub = await api().used_by_many(gone); } catch (e) { ub = {}; }
    busy(false);
    const hit = Object.keys(ub);
    if (hit.length) {
      const scenes = [...new Set(hit.flatMap(p => ub[p]))];
      const a = await ask({
        title: scenes.length === 1 ? "A scene still uses what you are deleting"
                                   : "Scenes still use what you are deleting",
        factsFirst: true,
        facts: hit.slice(0, 8).map(p => [p, ub[p].length === 1
          ? "used by 1 scene" : "used by " + ub[p].length + " scenes"]),
        lines: ["After this submit they will open without it:"]
          .concat(scenes.slice(0, 6).map(s => ({ text: s, mono: true })))
          .concat(scenes.length > 6 ? ["…and " + (scenes.length - 6) + " more"] : [])
          .concat(["If the file moved somewhere else, those scenes have to be " +
                   "pointed at the new place first."]),
        ok: "Delete anyway", danger: true,
      });
      if (!a.ok) return;
    }
  }

  const review = $("c-review").checked && !$("c-review-l").classList.contains("hidden")
    ? reviewTasks().map(t => t.id) : [];
  busy(true, "Preparing…");
  let failed = null;
  try {
    toast(await api().do_commit(Array.from(selected), msg,
                               $("c-keep").checked, review), 9000);
    selected.clear(); $("c-msg").value = ""; delete drafts[pid()];
    $("c-review").checked = false;
  } catch (e) { failed = e; }
  busy(false);
  if (failed) fail(failed);
  if (review.length) loadTasks(true);
  await refresh();
};

/* --- проєкти ---------------------------------------------------------- */

$("p-sel").onchange = async () => {
  const to = $("p-sel").value;
  if (!to || to === pid()) return;
  busy(true, "Switching project…");
  try {
    drafts[pid()] = $("c-msg").value;   // чернетка лишається у СВОГО проєкту
    await api().switch_project(to);
    gen++;                              // відповіді старого проєкту — за борт
    selected.clear();
    hist = null;
    view = "files";
    $("c-msg").value = drafts[to] || "";
    $("srv").classList.add("hidden");
    resetExplorer();
    lastFilesSig = null;
    logRows = []; logRev = null;
    for (const k of Object.keys(revCache)) delete revCache[k];
  } catch (e) {
    toast(clean(e), 8000);
    $("p-sel").value = pid();
    busy(false);
    return;
  }
  await refresh();
  busy(false);
};

// Вибір «лишити локи» памʼятаємо: це властивість звички людини, а не
// одного коміту.
$("c-keep").onchange = () => {
  api().set_pref("keep_locks", $("c-keep").checked).catch(() => {});
  if (st && st.prefs) st.prefs.keep_locks = $("c-keep").checked;
};

$("p-add").onclick = () => showSetup(true);

/* Зміна адреси сервера. Окрема дія, а не тільки реакція на «проєкт переїхав»:
   сервер може змінити адресу так, що стара перестане відповідати взагалі —
   тоді підказки від нього не буде, і людині потрібен ручний шлях. Робоча копія
   лишається на місці: svn relocate звіряє UUID репозиторію й відмовиться, якщо
   вказати чужий сервер. */
function curProject() {
  return ((st && st.projects) || []).find(x => x.id === st.pid) || {};
}

$("b-server").onclick = () => {
  $("srv-url").value = curProject().url || "";
  $("srv").classList.remove("hidden");
  $("srv-url").focus();
  $("srv-url").select();
};
$("srv-cancel").onclick = () => $("srv").classList.add("hidden");
$("srv-save").onclick = () => {
  const u = $("srv-url").value.trim();
  if (!u) return;
  if (u === curProject().url) { $("srv").classList.add("hidden"); return; }
  $("srv").classList.add("hidden");
  act("relocate", [u], "Changing the server address…");
};
$("srv-url").onkeydown = e => {
  if (e.key === "Enter") $("srv-save").click();
  if (e.key === "Escape") $("srv-cancel").click();
};

$("b-forget").onclick = () => forget();
$("brk-forget").onclick = () => forget();
function forget() {
  if (!st) return;
  ask({
    title: "Remove “" + st.name + "” from the list?",
    lines: ["The files on disk are NOT deleted — the project just disappears " +
            "from APSVN.",
            { text: "If you still hold locks, nobody else will be able to edit " +
                    "those files until you connect to this project again.",
              warn: true }],
    ok: "Remove from list", danger: true,
  }).then(a => {
    if (!a.ok) return;
    gen++;
    act("forget_project", [st.pid], "Removing from the list…");
  });
}

$("brk-retry").onclick = async () => {
  busy(true, "Checking the folder…"); await refresh(); busy(false);
};
$("brk-where").onclick = async () => {
  const d = await api().pick_folder();
  if (!d) return;
  showSetup(true);
  $("s-url").value = (st && st.projects.find(p => p.id === st.pid) || {}).url || "";
  $("s-dir").value = d;
  $("s-name").value = st.name || "";
  $("s-msg").textContent = "Enter your user name and password — the project will pick up from the new folder.";
};

/* --- майстер підключення ---------------------------------------------- */

/* Підключення проєктів. Головний шлях — увійти на сервер студії ОДИН раз:
   APSVN показує проєкти, які можна взяти, людина позначає потрібні й вибирає,
   КУДИ їх класти, а теку кожного проєкту (<куди>\<ім'я>) робить сам. Вже є
   підключений проєкт на тому сервері — вхід береться з нього, пароль не
   питаємо. Старий шлях «за адресою проєкту» лишається — для будь-якого
   іншого сервера Subversion. */
let studioCreds = null;           // введене зараз {address, user, password}; null — збережений вхід

function setupPane(name) {
  for (const p of ["login", "projects", "manual"])
    $("s-" + p).classList.toggle("hidden", p !== name);
  const first = { login: $("s-host").value ? "s-luser" : "s-host",
                  projects: null, manual: "s-url" }[name];
  if (first) setTimeout(() => $(first).focus(), 0);
}

async function showSetup(cancelable) {
  $("setup").classList.remove("hidden");
  $("main").classList.add("hidden");
  $("s-title").textContent = cancelable ? "Add a project" : "Connect to a project";
  document.querySelectorAll(".s-cancel").forEach(
    b => b.classList.toggle("hidden", !cancelable));
  $("s-msg").textContent = (!cancelable && st && st.error) ? st.error : "";
  let known = null;
  try { known = await api().studio_known(); } catch (e) { known = null; }
  if (known) {
    $("s-host").value = known.address.replace(/^https:\/\//, "");
    $("s-luser").value = known.user;
    return listStudio(null);
  }
  setupPane("login");
}

document.querySelectorAll(".s-cancel").forEach(b => b.onclick = () => {
  $("setup").classList.add("hidden");
  $("main").classList.remove("hidden");
  $("s-msg").textContent = "";
  $("s-lpass").value = "";
  studioCreds = null;
});
$("s-to-manual").onclick = () => { $("s-msg").textContent = ""; setupPane("manual"); };
$("s-to-studio").onclick = () => { $("s-msg").textContent = ""; setupPane("login"); };
$("s-relogin").onclick = () => {
  studioCreds = null;
  $("s-lpass").value = "";
  $("s-msg").textContent = "";
  setupPane("login");
};
$("s-list").onclick = () => {
  const c = { address: $("s-host").value.trim(), user: $("s-luser").value.trim(),
              password: $("s-lpass").value };
  if (!c.address || !c.user || !c.password) {
    $("s-msg").textContent = "Fill in the server, your user name and password";
    return;
  }
  listStudio(c);
};
$("s-lpass").onkeydown = e => { if (e.key === "Enter") $("s-list").click(); };

async function listStudio(creds) {
  $("s-msg").textContent = "";
  busy(true, "Asking the server which projects you can take…");
  let d;
  try {
    d = creds ? await api().studio_projects(creds.address, creds.user, creds.password)
              : await api().studio_projects();
  } catch (e) {
    busy(false);
    setupPane("login");
    $("s-msg").textContent = clean(e);
    return;
  }
  busy(false);
  studioCreds = creds;
  $("s-who").textContent = "Signed in as " + d.user + " · " +
    d.address.replace(/^https?:\/\//, "");
  const box = $("s-list-box");
  box.innerHTML = "";
  if (!d.projects.length) {
    box.innerHTML = "<div class='empty' style='padding:18px'>There are no projects " +
      "for you on this server yet — ask your administrator to add you.</div>";
  }
  for (const p of d.projects) {
    const row = document.createElement("label");
    row.className = "s-p" + (p.have.length ? " have" : "");
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.value = p.name;
    cb.disabled = p.have.length > 0;
    cb.checked = p.have.length > 0;
    cb.onchange = syncStudioWhere;
    const t = document.createElement("div");
    const n = document.createElement("div");
    n.className = "s-n"; n.textContent = p.name;
    const m = document.createElement("div");
    m.className = "s-m";
    m.textContent = p.have.length ? "already on this computer: " + p.have.join(", ")
      : (p.date ? "last change " + ago(p.date) + (p.author ? " by " + p.author : "") : "");
    t.append(n, m);
    row.append(cb, t);
    if (p.archived) row.append(chip("archived — read-only", ""));
    box.append(row);
  }
  if (!$("s-base").value) $("s-base").value = d.base || "";
  syncStudioWhere();
  setupPane("projects");
}

function studioPicked() {
  return [...document.querySelectorAll("#s-list-box input:checked:not(:disabled)")]
    .map(c => c.value);
}

// Під полем «куди» — куди саме ляже проєкт: <куди>\<ім'я>.
function syncStudioWhere() {
  const base = $("s-base").value.trim().replace(/[\\/]+$/, "");
  const names = studioPicked();
  const sep = base.includes("/") && !base.includes("\\") ? "/" : "\\";
  $("s-where").textContent = !base ? ""
    : names.length ? "→ " + names.map(n => base + sep + n).join("\n→ ")
    : "each project gets its own folder here, named after it";
  $("s-take").textContent = names.length > 1 ? "Download " + names.length + " projects"
                                             : "Download";
}
$("s-base").oninput = syncStudioWhere;
$("s-base-pick").onclick = async () => {
  const d = await api().pick_folder();
  if (d) { $("s-base").value = d; syncStudioWhere(); }
};

$("s-take").onclick = async () => {
  const names = studioPicked();
  const base = $("s-base").value.trim();
  $("s-msg").textContent = "";
  if (!names.length) { $("s-msg").textContent = "Tick the projects you want"; return; }
  if (!base) { $("s-msg").textContent = "Choose where to put them"; return; }
  const c = studioCreds, done = [], failed = [];
  for (let i = 0; i < names.length; i++) {
    busy(true, "Downloading " + (names.length > 1 ? (i + 1) + " of " + names.length +
         " — " : "") + names[i] + ". The first time can take a while — keep this " +
         "window open.");
    try {
      await api().add_studio_project(names[i], base, c ? c.address : null,
                                     c ? c.user : null, c ? c.password : null);
      done.push(names[i]);
    } catch (e) {
      failed.push(names[i] + " — " + clean(e));
    }
  }
  busy(false);
  if (done.length) {
    gen++;
    selected.clear();
    $("s-lpass").value = "";
    studioCreds = null;
  }
  if (failed.length) {
    await ask({ title: done.length ? "Not every project was taken"
                                   : "The projects were not taken",
                lines: failed, ok: "OK", noCancel: true });
  }
  if (done.length) {
    $("setup").classList.add("hidden");
    await refresh();
  }
};
$("s-pick").onclick = async () => {
  const d = await api().pick_folder();
  if (d) $("s-dir").value = d;
};
$("s-go").onclick = async () => {
  $("s-msg").textContent = "";
  busy(true, "Downloading the project. The first time can take a while — keep this window open.");
  try {
    await api().add_project($("s-url").value.trim(), $("s-dir").value.trim(),
                            $("s-user").value.trim(), $("s-pass").value,
                            $("s-name").value.trim());
    gen++;
    selected.clear();
    ["s-url", "s-dir", "s-user", "s-pass", "s-name"].forEach(i => $(i).value = "");
    $("setup").classList.add("hidden");
    await refresh();
  } catch (e) {
    $("s-msg").textContent = clean(e);
  }
  busy(false);
};

/* --- вкладки ---------------------------------------------------------- */

document.querySelectorAll(".tab").forEach(b => b.onclick = async () => {
  const t = b.dataset.tab;
  if (t === "browse") { showView("browse"); return openDir(brPath, { history: true }); }
  if (t === "history") { showView("log"); return loadLog(); }
  if (t === "tasks") {
    showView("tasks"); renderTaskList();
    return loadTasks(true);           // вкладку відкрили — хочуть свіже
  }
  showView("files"); renderFiles();
});

/* --- історія проєкту -------------------------------------------------
   Дві панелі: ліворуч коміти, праворуч — що в обраному сталося.
   Перелік файлів тягнемо НА ВИМОГУ, коли коміт обрали: це 0.1 с і 300
   байтів на коміт, а одразу на всі сорок було б півмегабайта через міст
   між Python і вебвʼю заради одного, який справді відкриють. */
let logRows = [], logRev = null;
const revCache = {};              // ревізія -> список файлів, читаємо раз
let revPick = new Set();          // що позначено в правій панелі

// «2 years ago» — так час читається одним поглядом, а точну дату лишаємо
// в підказці й у правій панелі.
function ago(str) {
  const t = Date.parse((str || "").replace(" ", "T"));
  if (!t) return str || "";
  const sec = (Date.now() - t) / 1000;
  if (sec < 90) return "just now";
  const step = [[60, "minute"], [3600, "hour"], [86400, "day"],
                [604800, "week"], [2629800, "month"], [31557600, "year"]];
  let unit = "minute", div = 60;
  for (const [d, u] of step) if (sec >= d) { div = d; unit = u; }
  const n = Math.floor(sec / div);
  return n + " " + unit + (n === 1 ? "" : "s") + " ago";
}

// keep — оновити на місці (після «Get latest»): без «Reading history…», з тією
// самою прокруткою і тим самим вибраним комітом, якщо він є й далі.
/* Пошук в історії (finder.commits): коміти, у яких слова є в описі, в імені
   автора або в шляхах змінених файлів — ассет, шот, файл. Журнал зі шляхами
   бекенд тягне раз і пам'ятає, тож кожна літера не ходить на сервер. */
let logQuery = "", logFindTimer = null, logFindNo = 0;
$("log-q").oninput = () => {
  clearTimeout(logFindTimer);
  logFindTimer = setTimeout(() => findInLog($("log-q").value), 350);
};
searchBox("log-q", () => { clearTimeout(logFindTimer); findInLog(""); });
$("log-q").addEventListener("keydown", ev => {
  if (ev.key !== "Enter") return;
  clearTimeout(logFindTimer);
  findInLog($("log-q").value);
});

async function findInLog(q, quiet) {
  const query = String(q || "").trim();
  const mine = ++logFindNo;
  if (!query) {
    const was = logQuery;
    logQuery = "";
    $("log-count").textContent = "";
    if (was) return loadLog();
    return;
  }
  logQuery = query;
  const box = $("log");
  if (!quiet) box.innerHTML = "<div class='empty'>Searching the history…</div>";
  let d;
  try { d = await api().search_log(query); }
  catch (e) {
    if (mine !== logFindNo) return;
    box.innerHTML = "<div class='empty'>Could not search the history</div>";
    return fail(e);
  }
  if (mine !== logFindNo) return;
  const n = d.total || 0;
  $("log-count").textContent = (n === 1 ? "1 commit" : n + " commits") +
    (d.more ? " · searched the last " + d.searched : "");
  paintLog(d.rows, query, quiet);
}

async function loadLog(keep) {
  if (logQuery) return findInLog(logQuery, keep);
  const box = $("log");
  const quiet = keep && logRows.length > 0;
  if (!quiet) box.innerHTML = "<div class='empty'>Reading history…</div>";
  let rows;
  try { rows = await api().get_log(); } catch (e) { rows = []; }
  if (logQuery) return;                 // поки читали, людина почала шукати
  paintLog(rows, null, quiet);
}

function paintLog(rows, found, quiet) {
  const box = $("log");
  logRows = rows;
  if (!logRows.length) {
    box.innerHTML = "<div class='empty'></div>";
    box.firstChild.textContent = found ? "No commit mentions “" + found + "”"
                                       : "No history yet";
    $("hist-side").innerHTML = found
      ? "<div class='br-empty'>Nothing found</div>"
      : "<div class='br-empty'>Nothing has been submitted yet</div>";
    return;
  }
  const top = box.scrollTop;
  box.innerHTML = "";
  for (const e of logRows) {
    const d = document.createElement("div");
    d.className = "le";
    d.dataset.rev = e.rev;
    const m = document.createElement("div");
    m.className = "m";
    m.textContent = e.msg || "(no note)";
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = e.author + " · " + ago(e.date);
    meta.title = e.date;
    d.append(m, meta);
    if (e.hits && e.hits.length) {
      // чому коміт знайшовся: самий опис («правки») цього не скаже
      const h = document.createElement("div");
      h.className = "hits";
      labelEl(h, "📄 " + e.hits.join(", ") +
        (e.nhits > e.hits.length ? " +" + (e.nhits - e.hits.length) + " more" : ""));
      h.title = e.hits.join("\n");
      d.append(h);
    }
    d.onclick = () => pickCommit(e.rev);
    box.append(d);
  }
  if (quiet) box.scrollTop = top;
  const again = (quiet || found) && logRows.some(r => String(r.rev) === String(logRev));
  pickCommit(again ? logRev : logRows[0].rev);   // щось має бути показано одразу
}

function pickCommit(rev) {
  logRev = rev;
  revPick.clear();                // вибір належить комітові, не панелі
  document.querySelectorAll("#log .le").forEach(
    n => n.classList.toggle("on", n.dataset.rev === String(rev)));
  renderCommit();
}

async function renderCommit() {
  const rev = logRev;
  const side = $("hist-side");
  const e = logRows.find(x => String(x.rev) === String(rev));
  if (!e) { side.innerHTML = "<div class='br-empty'>Pick a commit</div>"; return; }

  side.innerHTML = "";
  const head = document.createElement("div");
  head.className = "ch-head";
  const msg = document.createElement("div");
  msg.className = "ch-msg";
  msg.textContent = e.msg || "(no note)";
  const who = document.createElement("div");
  who.className = "ch-who";
  who.textContent = e.author + " · " + e.date + " · commit " + e.rev;
  head.append(msg, who);
  side.append(head);

  const count = document.createElement("div");
  count.className = "ch-count";
  count.textContent = "Reading what changed…";
  side.append(count);
  const list = document.createElement("div");
  list.className = "ch-files";
  side.append(list);

  let d = revCache[rev];
  if (!d) {
    try { d = await api().revision_files(rev); }
    catch (err) { d = null; }
    if (d) revCache[rev] = d;
  }
  if (logRev !== rev) return;           // поки читали, обрали інший коміт
  if (!d) { count.textContent = "Could not read what changed"; return; }

  const n = d.total || 0;
  count.textContent = n === 1 ? "1 changed file" : n + " changed files";
  // Картинки змінених файлів — як у переглядачі на сайті. Місце під них є в
  // кожному рядку, щоб імена стояли рівно, а не стрибали там, де картинка
  // доїхала. Видалений файл показуємо таким, яким він був ДО коміту.
  const pics = srvOn();
  const want = [];
  for (const f of d.files) {
    const row = document.createElement("div");
    row.className = "ch-f";
    if (pics) {
      const th = document.createElement("span");
      th.className = "ch-thumb";
      row.append(th);
      if (f.kind !== "dir" && PREVIEWABLE.test(f.path) && want.length < 40) {
        const r = f.action === "D" ? Number(rev) - 1 : Number(rev);
        want.push({ path: f.path, rev: r, th: th });
      }
    }
    const mark = document.createElement("span");
    mark.className = "ch-mark " + f.action;
    mark.textContent = { A: "+", M: "●", D: "−", R: "↻" }[f.action] || "●";
    mark.title = f.action_text;
    // Тека втрачає початок, імʼя файлу видно завжди. Альтернатива —
    // direction:rtl на весь рядок — коротша, але переставляє кінцеві
    // дужки й крапки в іменах на кшталт "render (final).png".
    const i = f.path.lastIndexOf("/");
    const nm = document.createElement("div");
    nm.className = "ch-p";
    nm.title = f.path;
    if (i > 0) {
      const dir = document.createElement("span");
      dir.className = "ch-dir";
      dir.textContent = f.path.slice(0, i + 1);
      nm.append(dir);
    }
    const base = document.createElement("span");
    base.className = "ch-name";
    base.textContent = i > 0 ? f.path.slice(i + 1) : f.path;
    nm.append(base);
    row.append(mark, nm);
    if (f.props_only) row.append(chip("settings only", ""));
    // Теку відкотити не можна: svn відновлює файли, а не дерева, і обіцяти
    // тут більше, ніж ми вміємо, гірше, ніж не пропонувати зовсім.
    if (f.kind !== "dir") {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "ch-cb";
      cb.checked = revPick.has(f.path);
      cb.title = "pick this file to bring back";
      cb.onchange = () => {
        cb.checked ? revPick.add(f.path) : revPick.delete(f.path);
        syncRevBar();
      };
      row.prepend(cb);
    } else {
      const gap = document.createElement("span");
      gap.className = "ch-cb-gap";
      row.prepend(gap);
    }
    list.append(row);
  }
  if (d.truncated) {
    const w = document.createElement("div");
    w.className = "ch-more";
    w.textContent = "…showing the first " + d.files.length + " of " + n +
                    ". This looks like the commit that first filled the project.";
    list.append(w);
  }
  syncRevBar();
  if (want.length) fillThumbs(want, () => logRev === rev);
}

/* Картинки з сервера в заготовлені місця. Уже бачене — з пам'яті одразу,
   решту — одним запитом (сервер качає їх паралельно). still() — чи людина
   досі дивиться туди ж: відповідь могла приїхати, коли вже обрано інше. */
const THUMBS = new Map();           // "шлях@ревізія" -> data:URI | null

async function fillThumbs(want, still) {
  const put = (w, uri) => {
    if (!uri) return;
    const im = document.createElement("img");
    im.src = uri; im.alt = "";
    w.th.replaceChildren(im);
  };
  const ask_ = [];
  for (const w of want) {
    const key = w.path + "@" + (w.rev == null ? "" : w.rev);
    if (THUMBS.has(key)) put(w, THUMBS.get(key));
    else ask_.push(w);
  }
  if (!ask_.length) return;
  let got = {};
  try {
    got = await api().previews(ask_.map(w => ({ path: w.path, rev: w.rev })));
  } catch (e) { return; }
  for (const w of ask_) {
    const key = w.path + "@" + (w.rev == null ? "" : w.rev);
    // «ще готується» не запам'ятовуємо: за хвилину картинка вже буде
    if (got[key]) THUMBS.set(key, got[key]);
    if (still()) put(w, got[key]);
  }
}

/* --- відкат просто з історії -------------------------------------------
   Смужка з'являється, лише коли є що позначати: порожня кнопка «повернути»
   під кожним комітом виглядала б як запрошення натиснути навмання. */
function syncRevBar() {
  const bar = $("ch-bar"), d = revCache[logRev];
  const pickable = d ? d.files.filter(f => f.kind !== "dir") : [];
  const n = revPick.size;
  bar.classList.toggle("hidden", !pickable.length);
  $("ch-all").checked = pickable.length > 0 &&
                        pickable.every(f => revPick.has(f.path));
  $("ch-count").textContent = n
    ? (n === 1 ? "1 file picked" : n + " files picked")
    : "Pick files to bring back";
  $("ch-restore").disabled = !n;
  labelEl($("ch-restore"), n > 1
    ? "↺ Bring back these " + n : "↺ Bring back");
}

$("ch-all").onchange = () => {
  const d = revCache[logRev];
  const pickable = d ? d.files.filter(f => f.kind !== "dir") : [];
  revPick.clear();
  if ($("ch-all").checked) for (const f of pickable) revPick.add(f.path);
  renderCommit();
};

$("ch-restore").onclick = async () => {
  const d = revCache[logRev], rev = logRev;
  if (!d || !revPick.size) return;
  const picked = d.files.filter(f => revPick.has(f.path));
  const gone = picked.filter(f => f.action === "D");
  const lines = ["Your files will become exactly what they were in that commit."];
  // Про видалені кажемо окремо: їх беремо з ПОПЕРЕДНЬОГО коміту, бо в цьому
  // їх уже немає. Людина має розуміти, що саме отримає.
  if (gone.length)
    lines.push((gone.length === 1 ? "One of them was deleted"
                                  : gone.length + " of them were deleted") +
               " in this commit, so it comes back as it was just before.");
  lines.push("A copy of what you have right now goes to “Safety copies” first.");
  lines.push("Nothing is sent to the server — you still have to press Submit " +
             "afterwards.");
  const a = await ask({
    title: picked.length === 1 ? "Bring this file back?"
                              : "Bring back " + picked.length + " files?",
    facts: picked.slice(0, 10).map(f => [f.path, f.action_text])
      .concat(picked.length > 10
        ? [["…and " + (picked.length - 10) + " more", ""]] : []),
    lines: lines,
    ok: "Bring them back", danger: true,
  });
  if (!a.ok) return;
  await act("restore_many", [rev, picked.map(
    f => ({ path: f.path, action: f.action }))], "Bringing files back…");
  revPick.clear();
  renderCommit();
};

/* --- сервер студії: задачі ----------------------------------------------
   Усе нижче — доповнення. Немає сервера з API (інша програма, старий образ,
   офлайн) — вкладки задач немає, позначок немає, картинок немає, а решта
   APSVN працює так само. Жодна з цих функцій не має права зламати список
   змін чи здачу, тому кожна невдача тут тиха. */

// Що сервер уміє показати картинкою і що може бути залежністю .blend —
// ті самі списки, що в server_api.py (а там — як на сервері).
const PREVIEWABLE = /\.(blend|psd|psb|png|jpe?g|webp|gif|bmp|tga|tiff?)$/i;
const USABLE = /\.(blend|png|jpe?g|tga|tiff?|exr|hdr|bmp|webp|gif|psd|dds|jp2|cin|dpx|mp4|mov|avi|mkv|webm|mpe?g|ogv|wav|mp3|ogg|flac|aac|m4a|ttf|otf|woff2?|pfb|abc|usd[acz]?|vdb)$/i;
const STATUS_NAME = { todo: "To do", wip: "In progress", wfa: "Review",
                      retake: "Retake", done: "Done" };

let srvInfo = null;               // server_status()
let tasksData = null;             // tasks_overview()
let tasksSigLast = null;          // щоб не перемальовувати без змін
let taskSel = null;               // відкрита праворуч задача
let taskDone = null;              // мої завершені — лише на вимогу
let srvPid = null;                // для якого проєкту все це

const srvOn = () => !!(srvInfo && srvInfo.ok);
const tasksOn = () => !!(srvInfo && srvInfo.ok && srvInfo.tasks);
// Мої незавершені. Список приходить з УСІМА задачами проєкту, завершеними
// теж, — вони потрібні правилу «чий файл» (див. ownersOf).
const myTasks = () => ((tasksData && tasksData.tasks) || [])
  .filter(t => t.mine && t.status !== "done");
const me = () => (tasksData && tasksData.me) || (srvInfo && srvInfo.me) || (st && st.me);

/* Тема студії (studio_look): назва, кольори й лого, які адміністратор задав
   у панелі сервера (Theme). Не задав нічого — вигляд APSVN; задав частину —
   підміняємо лише її. APSVN темний, тож для тексту й рамок — accent_dark. */
let lookSig = null;
const APSVN_ICON = $("brand-ico").getAttribute("src");   // своя іконка — повертати її

function hexMix(a, b, t) {                  // a·t + b·(1−t), обидва «#rrggbb»
  const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const x = rgb(a), y = rgb(b);
  return "#" + x.map((v, i) => Math.round(v * t + y[i] * (1 - t))
    .toString(16).padStart(2, "0")).join("");
}

// Яскравість кольору 0..1 — щоб знати, темний фон студії чи світлий.
function lum(h) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function initialsOf(name) {
  const w = String(name || "").replace(/([a-zа-яіїєґ])([A-ZА-ЯІЇЄҐ])/g, "$1 $2")
    .split(/[\s_.\-]+/).filter(Boolean);
  return ((w[0] || "?")[0] + (w[1] ? w[1][0] : (w[0] || "").slice(1, 2))).toUpperCase();
}

function applyLook(l) {
  const sig = JSON.stringify(l || null);
  if (sig === lookSig) return;
  lookSig = sig;
  const on = !!(l && l.themed);
  const c = on ? l.colors : {};
  const root = document.documentElement.style;
  const set = (k, v) => v ? root.setProperty(k, v) : root.removeProperty(k);
  const both = c.background && c.on_background;
  set("--acc", c.accent_dark);
  set("--primary", c.primary);
  set("--on-primary", c.on_primary);
  set("--head-bg", c.background);
  set("--head-tx", c.on_background);
  set("--head-dim", both ? hexMix(c.on_background, c.background, 0.7) : null);
  set("--head-line", both ? hexMix(c.on_background, c.background, 0.25) : null);
  // Темний фон студії — у нього весь каркас: бічна панель, смуги, поля,
  // рамки, наведення. Інакше шапка була б сірою, а решта — синюватою APSVN.
  // Світлий — лише шапка: APSVN темний, і білий каркас його зламав би.
  const B = c.background, T = c.on_background || "#ffffff";
  const dark = !!B && lum(B) < 0.35;
  set("--panel", dark ? B : null);
  set("--bg", dark ? hexMix(B, "#000000", 0.8) : null);
  set("--side", dark ? hexMix(B, "#000000", 0.9) : null);
  set("--input", dark ? hexMix(B, "#000000", 0.6) : null);
  set("--hover", dark ? hexMix(T, B, 0.05) : null);
  set("--raise", dark ? hexMix(T, B, 0.09) : null);
  set("--line", dark ? hexMix(T, B, 0.16) : null);
  set("--field", dark ? hexMix(T, B, 0.28) : null);
  set("--dim", dark ? hexMix(T, B, 0.6) : null);
  // Виділене — нейтральним світлішим тлом, не кольором студії: жовтий,
  // підмішаний у темне, давав болотно-оливковий, а колір студії має лишатися
  // за головними діями. Місце показує смужка акценту зліва.
  set("--sel", dark ? hexMix(T, B, 0.09) : null);
  const ico = $("brand-ico"), ini = $("brand-initials"), brand = $("brand");
  if (on) {
    brand.textContent = l.name || "APSVN";
    brand.title = "APSVN";
    if (l.logo) {
      ico.src = l.logo;
      ico.classList.add("logo");
      ico.classList.remove("hidden");
      ini.classList.add("hidden");
    } else {
      ico.classList.add("hidden");
      ini.textContent = initialsOf(l.name || "APSVN");
      ini.classList.remove("hidden");
    }
  } else {
    brand.textContent = "APSVN";
    brand.title = "";
    ico.src = APSVN_ICON;
    ico.classList.remove("logo", "hidden");
    ini.classList.add("hidden");
  }
  api().window_colors(c.background || null, c.on_background || null).catch(() => {});
}

async function loadLook(fresh) {
  const mine = gen;
  let l;
  try { l = await api().studio_look(!!fresh); } catch (e) { return; }
  if (mine === gen) applyLook(l);
}

async function initServer() {
  const mine = gen;
  let s = null;
  try { s = await api().server_status(false); } catch (e) { s = null; }
  if (mine !== gen) return;
  srvInfo = s;
  loadLook(true);
  // «ще невідомо» — копію ще не читали (іде передача). Спитаємо трохи згодом.
  // Сервер не відповів — теж спитаємо ще, коли мине його пам'ять про невдачу
  // (хвилина; для відмови в паролі — п'ять). Інакше після ранку без мережі
  // задачі не з'явилися б до перезапуску програми.
  const again = !s ? 65000 : s.why === "later" ? 4000
    : s.why === "error" ? ((s.code === 401 || s.code === 429) ? 310000 : 65000)
    : 0;
  if (again) setTimeout(() => { if (mine === gen) initServer(); }, again);
  renderTaskBadge();
  if (tasksOn()) loadTasks(false);
  else if (view === "tasks") { showView("files"); renderFiles(); }
}

async function loadTasks(force) {
  if (!tasksOn()) return;
  const mine = gen;
  let o = null;
  try { o = await api().tasks_overview(!!force); } catch (e) { o = null; }
  if (mine !== gen || !o) return;
  tasksData = o;
  const sig = JSON.stringify([o.error || "", (o.tasks || []).map(
    t => [t.id, t.status, t.assignees, t.local, t.due, t.overdue])]);
  const changed = sig !== tasksSigLast;
  tasksSigLast = sig;
  renderTaskBadge();
  // Як і список змін: без змін — не перемальовуємо, інакше щопівхвилини
  // картка під курсором втрачала б підсвітку, а прокрутка — місце.
  if (changed && view === "tasks") renderTaskList();
  if (changed && view === "files") renderFiles();   // позначки в рядках
  else syncBar();
}

// Задачі, що накривають файл: на ньому самому або на теці над ним (так само
// рахує й сервер, зокрема для м'якого локу). Найближча — першою.
function tasksFor(path) {
  const p = String(path || "").replace(/^\/+|\/+$/g, "");
  return ((tasksData && tasksData.tasks) || [])
    .filter(t => t.local != null &&
            (t.local === p || t.local === "" || p.startsWith(t.local + "/")))
    .sort((a, b) => b.local.length - a.local.length);
}

function taskSig(path) {
  return tasksFor(path).map(t => t.id + t.status + t.assignees.join()).join("|");
}

/* Позначка задачі в рядку. Своя — статусом і кольором; чужа — ІМЕНЕМ: саме
   це людина має знати ще до того, як спробує зайняти файл. Якщо в проєкті
   ввімкнено м'який лок, сервер однаково не дасть — але краще знати наперед,
   ніж дізнатися з відмови. */
/* Чий зараз файл — ДЗЕРКАЛО серверного правила (tracker.owners, фаза 4), за
   яким вирішує й хук м'якого локу. Розійтися з ним не можна: позначка
   «вільний», а потім відмова хука, — гірше, ніж жодної позначки.
     * вирішує найближчий рівень: задача на самому файлі важливіша за задачу
       на теці шоту над ним — навіть прийнята (тоді файл нічий);
     * на цьому рівні — кроки, до яких дійшла черга (Blocking, а не Animation,
       що чекає на нього); чекають усі — тоді всі незавершені.
   -> [люди, поточні задачі]; порожні люди — здати може будь-хто. */
function ownersOf(path) {
  const cover = tasksFor(path);                 // найглибші — першими
  if (!cover.length) return [new Set(), []];
  const deepest = cover[0].local.length;
  const level = cover.filter(t => t.local.length === deepest && t.status !== "done");
  const now = level.filter(t => !(t.waiting_for || []).length);
  const current = now.length ? now : level;
  const people = new Set();
  for (const t of current) for (const a of t.assignees) people.add(a);
  return [people, current];
}

// Незавершені задачі найближчого рівня — для бічних панелей.
function levelTasks(path) {
  const cover = tasksFor(path);
  if (!cover.length) return [];
  const deepest = cover[0].local.length;
  return cover.filter(t => t.local.length === deepest && t.status !== "done");
}

/* Позначка задачі в рядку. Своя — статусом і кольором; чужа — ІМЕНЕМ: саме
   це людина має знати ще до того, як спробує зайняти файл. Своя, до якої ще
   не дійшла черга, — «📋 Next»: файл поки що в руках попереднього кроку. */
function taskChip(path) {
  const [people, current] = ownersOf(path);
  const mineNow = current.find(t => t.mine);
  if (mineNow) return chipOfTask(mineNow);
  const next = levelTasks(path).find(t => t.mine && t.waiting);
  if (people.size) return chipOfTask(current[0], people, next);
  return next ? chipOfTask(next) : null;
}

function chipOfTask(t, people, next) {
  const c = document.createElement("button");
  if (t.mine && t.waiting) {
    c.className = "chip task st-next";
    labelEl(c, "📋 Next");
    c.title = "your " + (t.type || "task") + " step — it starts when " +
      (t.waiting_for || []).join(", ") + " is accepted. Click to open it.";
  } else if (t.mine) {
    // Коротко: у рядку поруч ще статус файлу, кнопки й лок, а ім'я файлу
    // важливіше за все це. Тип і термін — у підказці та на вкладці задач.
    c.className = "chip task st-" + t.status;
    labelEl(c, "📋 " + t.status_name);
    c.title = "your task: " + (t.type || "task") + " · " + t.status_name +
      (t.due ? " — due " + t.due : "") + ". Click to open it.";
  } else {
    const who = [...(people || new Set(t.assignees))].sort().join(", ") || "nobody yet";
    c.className = "chip task other";
    labelEl(c, "📋 " + who);
    c.title = (t.type || "task") + " · " + t.status_name + " — assigned to " + who +
      ". You can still open the file; whatever you change is recorded in your name." +
      (next ? " Your " + (next.type || "") + " step comes after it." : "");
  }
  c.onclick = ev => { ev.stopPropagation(); openTask(t.id); };
  return c;
}

function taskLine(t) {
  const r = document.createElement("div");
  r.className = "side-l";
  r.append(chipOfTask(t));
  if (t.is_dir) {                   // задача на теці накриває і цей файл
    const w = document.createElement("span");
    w.className = "dim-l"; w.textContent = " — on the folder " + (t.local || "(project)");
    r.append(w);
  }
  return r;
}

// Мої задачі, які ця здача може відправити на перевірку: вибрано сам файл
// задачі, щось усередині теки задачі або теку, всередині якої вона лежить.
function reviewTasks() {
  if (!tasksData || !selected.size) return [];
  const out = new Map();
  for (const p of selected) {
    for (const t of tasksData.tasks || []) {
      if (!t.mine || t.local == null || t.waiting ||
          !["todo", "wip", "retake"].includes(t.status)) continue;
      if (t.local === p || t.local === "" || p.startsWith(t.local + "/") ||
          t.local.startsWith(p + "/"))
        out.set(t.id, t);
    }
  }
  return [...out.values()];
}

function renderTaskBadge() {
  $("tab-tasks-btn").classList.toggle("hidden", !tasksOn());
  const mine = myTasks();
  // рахуємо те, що чекає ДІЇ від людини: «на перевірці» чекає керівника, а
  // крок, до якого не дійшла черга, — попереднього кроку (сервер теж не
  // рахує його в «My tasks»)
  const todo = mine.filter(t => t.status !== "wfa" && !t.waiting).length;
  const hot = mine.some(t => !t.waiting && (t.status === "retake" || t.overdue));
  const b = $("tasks-n");
  b.textContent = todo ? String(todo) : "";
  b.classList.toggle("hidden", !todo);
  b.classList.toggle("hot", hot);
  $("tab-tasks-btn").title = hot ? "some of your tasks were sent back, or are overdue" : "";
}

const TASK_GROUPS = [
  ["retake", "Sent back", "your supervisor asked for changes"],
  ["wip", "In progress", "what you are working on"],
  ["todo", "To do", "not started yet"],
  ["wfa", "Waiting for review", "your supervisor will look at these"],
  // Крок чекає, поки керівник прийме попередній (Animation — Blocking). Не
  // робота на зараз: рухати його не можна, перший коміт його не починає.
  // Статуси, яких у нас немає: у Kitsu студія заводить свої (Ready, Approved…).
  // Раніше такі задачі не потрапляли в жодну групу — тобто зникали зі списку.
  ["other", "Other statuses", "as they are named in Kitsu"],
  ["next", "Coming up", "starts when the step before it is accepted"],
];
const KNOWN_GROUPS = new Set(["retake", "wip", "todo", "wfa"]);
const groupOf = t => t.waiting ? "next" : KNOWN_GROUPS.has(t.status) ? t.status : "other";

/* Задачі — лише свої; сам проєкт — усім (так вирішила студія 2026-09-25).
   Дерево й файли будь-кому з проєкту відкриває вкладка Explorer, хоч би на
   кого була задача: усе змінене однаково записується від імені людини. Чужа
   задача видна там позначкою на файлі й відкривається з неї, а що з нею
   можна зробити, вирішує сервер (права Kitsu). Дошка всіх задач — на сайті.
   (222e671 мав тут перемикач «Whole project»; його налаштування tasks_all
   тепер просто ніхто не читає.) */
let taskQuery = "";

$("tasks-q").oninput = () => { taskQuery = $("tasks-q").value; renderTaskList(); };
searchBox("tasks-q", () => { taskQuery = ""; renderTaskList(); });

function taskHit(t) {
  const ws = words(taskQuery);
  return !ws.length || hitAll(ws, [t.name, t.type, t.local || t.path, t.status_name,
                                   t.sequence].concat(t.assignees || []));
}

// Ctrl+F — до поля пошуку того вікна, яке відкрите.
document.addEventListener("keydown", ev => {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.key.toLowerCase() !== "f") return;
  if (!$("modal").classList.contains("hidden")) return;
  const id = { files: "files-q", browse: "br-q", log: "log-q", tasks: "tasks-q" }[view];
  const el = id && $(id);
  if (!el || el.offsetParent === null) return;       // поле сховане (змін немає)
  ev.preventDefault();
  el.focus();
  el.select();
});

function taskOrder(a, b) {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if ((a.due || "9") !== (b.due || "9")) return (a.due || "9") < (b.due || "9") ? -1 : 1;
  return a.name.localeCompare(b.name);
}

function renderTaskList() {
  const box = $("tasks-list");
  // Назва проєкту й так угорі, у випадайці: тут вона лише забирала місце
  // в рядку, де вже стоять фільтр і дві кнопки.
  $("tasks-title").textContent = "Tasks";
  const kitsu = !!(tasksData && tasksData.kitsu);
  $("tasks-web").title = kitsu ? "your tasks in all projects — “My Tasks” in Kitsu"
                               : "every task of yours, in all projects, on the studio website";
  $("tasks-board").title = kitsu ? "this project in Kitsu"
                                 : "the whole project's board on the studio website";
  const err = tasksData && !tasksData.ok && tasksData.error;
  $("tasks-warn").textContent = err ? "Could not refresh the tasks: " + err : "";
  $("tasks-warn").classList.toggle("hidden", !err);
  if (!tasksData) {
    box.innerHTML = "<div class='empty'>Reading your tasks…</div>";
    return;
  }
  const out = [], want = [];
  const card = t => {
    const c = document.createElement("div");
    c.className = "tk" + (t.id === taskSel ? " on" : "") + (t.gone ? " gone" : "");
    const th = document.createElement("div");
    th.className = "tk-thumb";
    th.append(ico(t.is_dir ? "folder" : "task"));
    if (!t.is_dir && t.local != null && PREVIEWABLE.test(t.local))
      want.push({ path: t.local, rev: null, th: th });
    const body = document.createElement("div");
    body.className = "tk-body";
    const nm = document.createElement("div");
    nm.className = "tk-name"; nm.textContent = t.name;
    const sub = document.createElement("div");
    sub.className = "tk-sub";
    const bits = [];
    if (t.type) bits.push(t.type);
    if (t.local == null) bits.push("not in your copy of the project");
    else if (t.local.includes("/")) bits.push(t.local.slice(0, t.local.lastIndexOf("/") + 1));
    sub.textContent = bits.join(" · ");
    body.append(nm, sub);
    if (t.due) {
      const due = document.createElement("div");
      due.className = "tk-due" + (t.overdue ? " late" : "");
      due.textContent = (t.overdue ? "overdue — was due " : "due ") + t.due;
      body.append(due);
    }
    if (t.waiting) {
      const w = document.createElement("div");
      w.className = "tk-due";
      w.textContent = "after " + t.waiting_for.join(", ");
      body.append(w);
    }
    c.append(th, body, t.waiting ? chip("Next", "st st-next")
                                 : chip(t.status_name, "st st-" + t.status));
    c.onclick = () => openTask(t.id);
    return c;
  };
  const head = (title, n, hint) => {
    const h = document.createElement("div");
    h.className = "grp";
    h.innerHTML = "<span class='gt'></span><span class='gn'></span><span class='gh'></span>";
    h.children[0].textContent = title;
    h.children[1].textContent = n;
    h.children[2].textContent = hint;
    return h;
  };

  const all = (tasksData && tasksData.tasks) || [];
  const pool = all.filter(t => t.status !== "done" && t.mine).filter(taskHit);
  for (const [status, title, hint] of TASK_GROUPS) {
    const rows = pool.filter(t => groupOf(t) === status).sort(taskOrder);
    if (!rows.length) continue;
    out.push(head(title, rows.length, hint));
    for (const t of rows) out.push(card(t));
  }
  if (!pool.length) {
    const e = document.createElement("div");
    e.className = "empty tasks-empty";
    e.textContent = taskQuery.trim() ? "Nothing matches “" + taskQuery.trim() + "”"
      : "Nothing assigned to you in this project right now 🎉";
    out.push(e);
  }
  if (taskDone === null) {
    const b = mini("Show my finished tasks", "", () => {
      // завершені вже приїхали разом з усіма (їх потребує правило «чий
      // файл»), тож окремий запит зайвий
      taskDone = all.filter(t => t.status === "done" && t.mine).slice(0, 200);
      renderTaskList();
    });
    b.classList.add("tk-more");
    out.push(b);
  } else if (taskDone.filter(taskHit).length) {
    const done = taskDone.filter(taskHit);
    out.push(head("Done", done.length, "accepted by a supervisor"));
    for (const t of done) out.push(card(t));
  } else {
    const e = document.createElement("div");
    e.className = "tk-none"; e.textContent = "No finished tasks yet.";
    out.push(e);
  }
  const top = box.scrollTop;
  box.replaceChildren(...out);
  box.scrollTop = top;
  if (want.length) fillThumbs(want, () => view === "tasks");
}

async function openTask(id) {
  taskSel = id;
  if (view !== "tasks") showView("tasks");
  renderTaskList();
  const side = $("task-side");
  side.innerHTML = "<div class='br-empty'>Reading the task…</div>";
  let d = null;
  try { d = await api().task_detail(id); }
  catch (e) {
    if (taskSel === id) side.innerHTML = "<div class='br-empty'>Could not read this task</div>";
    return fail(e);
  }
  if (taskSel !== id) return;
  renderTaskSide(d);
}

function agoEpoch(sec) {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const pad = n => String(n).padStart(2, "0");
  return ago(d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
             " " + pad(d.getHours()) + ":" + pad(d.getMinutes()));
}

// Що сталося — людськими словами. Коментар до зміни статусу («руки
// переробити») показується окремою бульбашкою: це найважливіше в стрічці.
const EVENT_TEXT = {
  created: e => "created the task" + (e.new ? " for " + e.new : ""),
  status: e => (e.old ? (STATUS_NAME[e.old] || e.old) + " → " : "") +
               (STATUS_NAME[e.new] || e.new),
  auto: e => (STATUS_NAME[e.old] || e.old) + " → " + (STATUS_NAME[e.new] || e.new) +
             " — on the first commit" + (e.rev ? " (commit " + e.rev + ")" : ""),
  comment: () => "commented",
  assign: e => "assigned it to " + (e.new || "nobody"),
  edit: e => "changed the " + (e.comment || "task") + ": " + (e.old || "—") +
             " → " + (e.new || "—"),
  moved: e => "the file moved: " + e.old + " → " + e.new,
  gone: () => "the file was removed from the project",
  back: () => "the file is back in the project",
};

// Незданого рецензент не побачить. Вміст теки задачі теж рахується.
function unsubmittedUnder(local) {
  if (local == null) return [];
  return ((st && st.files) || []).filter(f => isMine(f) &&
    (local === "" || f.path === local || f.path.startsWith(local + "/")));
}

function renderTaskSide(d) {
  const side = $("task-side");
  side.innerHTML = "";
  if (d.preview) {
    const img = document.createElement("img");
    img.className = "br-thumb"; img.src = d.preview; img.alt = "";
    side.append(img);
  }
  const nm = document.createElement("div");
  nm.className = "br-name"; nm.textContent = d.name;
  side.append(nm);
  const where = document.createElement("div");
  where.className = "tk-path";
  where.textContent = d.local != null ? (d.local || "(the whole project)")
                                      : d.path + " — not in your copy";
  side.append(where);

  const fact = (k, v, cls) => {
    if (v == null || v === "") return;
    const r = document.createElement("div");
    r.className = "br-fact";
    const a = document.createElement("span"); a.textContent = k;
    const b = document.createElement("b"); b.textContent = v;
    if (cls) b.className = cls;
    r.append(a, b); side.append(r);
  };
  const stRow = document.createElement("div");
  stRow.className = "br-fact";
  const stK = document.createElement("span"); stK.textContent = "status";
  stRow.append(stK, chip(d.status_name, "st st-" + d.status));
  side.append(stRow);
  fact("type", d.type);
  fact("assigned to", d.assignees.join(", ") || "nobody yet");
  if (d.waiting) fact("starts after", d.waiting_for.join(", ") + " is accepted");
  if (d.due) fact("due", d.due + (d.overdue ? " — overdue" : ""), d.overdue ? "late" : "");
  fact("set by", d.created_by);
  if (d.gone) fact("file", "no longer in the project", "late");

  // Кроки — лише дозволені виконавцю; «прийняти» й «повернути» —
  // справа керівника, і кнопок, які завжди відмовлять, тут немає.
  const acts = document.createElement("div");
  acts.className = "tk-acts";
  // Кроки — ті, що дозволив сервер САМЕ цій людині (права Kitsu): художнику
  // — у своїй задачі, керівнику — будь-які. Назви — як у Kitsu.
  const more = [];
  for (const to of d.moves || []) {
    if (to === "wfa") {
      acts.append(mini("✔ Send to review", "go", () => sendToReview(d)));
    } else if (to === "wip") {
      acts.append(mini(d.status === "todo" ? "▶ Start working" : "↩ Back to work",
                       "", () => moveTask(d, "wip")));
    } else if (to === "retake") {
      acts.append(mini("↩ " + ((d.move_names || {}).retake || "Retake"), "danger",
                       () => sendBack(d)));
    } else {
      const name = (d.move_names || {})[to] || STATUS_NAME[to] || to;
      more.push(mini("→ " + name, "", () => moveTask(d, to)));
    }
  }
  // Інші статуси Kitsu (керівникові їх буває з десяток) — за одним розкриттям:
  // поруч із «Send to review» вони лише розпорошують увагу (HIG, layout:
  // progressive disclosure). Коли інших дій немає, показуємо їх одразу.
  if (more.length && acts.children.length) {
    const box = document.createElement("div");
    box.className = "tk-acts hidden";
    box.append(...more);
    const t = mini("More statuses ▾", "", () => {
      const open = box.classList.toggle("hidden");
      t.textContent = open ? "More statuses ▾" : "Fewer statuses ▴";
    });
    acts.append(t);
    side.append(acts, box);
  } else {
    acts.append(...more);
    if (acts.children.length) side.append(acts);
  }
  // Шот задачі — кроки по черзі: хто до тебе, хто після. Місце тримаємо
  // одразу, щоб панель не стрибала, коли відповідь доїде.
  if (d.entity != null) {
    const holder = document.createElement("div");
    holder.className = "side-sec";
    side.append(holder);
    shotStrip(holder, d);
  }
  if (d.linked === false)
    side.append(dimLine("You are not linked to a person in Kitsu yet — you can look " +
                        "and open files, but not change the task. Ask an administrator."));
  if (d.waiting)
    side.append(dimLine("Not yours to start yet: it opens when " +
                        d.waiting_for.join(", ") + " is accepted. Your first commit " +
                        "does not start it, and it cannot be moved until then."));
  else if (!d.mine && !(d.moves || []).length && d.linked !== false)
    side.append(dimLine("Assigned to " + (d.assignees.join(", ") || "nobody") +
                        " — only they or a supervisor move it."));
  else if (d.status === "wfa")
    side.append(dimLine("Waiting for your supervisor — they accept it or send it back."));
  else if (d.status === "done")
    side.append(dimLine("Accepted — nothing left to do here."));

  // Файл задачі — ті самі дії, що в провіднику, і з тим самим «зайняти
  // перед відкриттям».
  if (d.local != null) {
    const f = ((st && st.files) || []).find(x => x.path === d.local) || {};
    if (d.on_disk && d.openable && d.waiting) {
      // Файл поки що в руках попереднього кроку: займати його не час (сервер
      // відмовить), а подивитися, як іде Blocking, — саме те, що треба.
      side.append(mini("👁 Look at it (read-only)", "",
                       () => act("open_file", [d.local, false], "Opening…")));
    } else if (d.on_disk && d.openable) {
      const it = { path: d.local, name: d.name, binary: d.binary,
                   lock_mine: f.lock_mine, lock_owner: f.lock_owner };
      side.append(mini(d.binary && !f.lock_mine ? "🔓 Lock and open" : "▶ Open", "",
                       () => openIt(it, () => loadTasks(true))));
    }
    if (d.on_disk || d.is_dir)
      side.append(mini("🗂 Show in folder", "", () => api().reveal(d.local)));
    if (d.on_disk)
      side.append(mini("🕘 History", "", () => openHistory(d.local)));
  }
  if (d.local != null && (d.on_disk || d.is_dir))
    side.append(mini("📂 Open in the Explorer tab", "", () => goExplore(d.local, d.is_dir)));
  // Задача живе в Kitsu — туди й веде; старий сервер — сторінка файлу на сайті.
  if (d.kitsu)
    side.append(mini("🌐 Open in Kitsu", "", () =>
      api().open_web("task", d.id).catch(e => fail(e))));
  else
    side.append(mini("🌐 On the studio website", "", () =>
      (d.local != null ? api().open_web("file", d.local)
                       : api().open_web("repo", d.path)).catch(e => fail(e))));
  // Задача на теці (ассет, шот) — показати, що в ній відкривати: інакше
  // «відкрити файл задачі» означало б іти шукати його в провіднику.
  if (d.is_dir && d.local != null) taskFiles(side, d);

  // Коментар — без зміни статусу: питання керівнику, «так і задумано» тощо.
  const sec = sideSection(side, "Comments and history");
  const ta = document.createElement("textarea");
  ta.className = "tk-comment"; ta.rows = 2;
  ta.placeholder = "Write a comment…";
  const send = mini("Send", "", async () => {
    const text = ta.value.trim();
    if (!text) return;
    send.disabled = true;
    try { await api().task_comment(d.id, text); }
    catch (e) { send.disabled = false; return fail(e); }
    openTask(d.id);
  });
  ta.onkeydown = e => { if (e.key === "Enter" && e.ctrlKey) send.click(); };
  const row = document.createElement("div");
  row.className = "tk-comment-row";
  row.append(ta, send);
  // Коментар у Kitsu пише виконавець або керівник — решті поле лише
  // відмовляло б; стрічку читати можуть усі.
  if (d.can_comment !== false) sec.append(row);
  else sec.append(dimLine("Only the assignee or a supervisor can comment on this task."));

  for (const e of d.events || []) {
    const ev = document.createElement("div");
    ev.className = "tk-ev";
    const h = document.createElement("div");
    h.className = "tk-ev-h";
    const who = document.createElement("b"); who.textContent = e.user || "server";
    const what = (EVENT_TEXT[e.kind] || (() => e.kind))(e);
    h.append(who, " " + what);
    const t = document.createElement("span");
    t.className = "tk-ev-t"; t.textContent = agoEpoch(e.at);
    h.append(t);
    ev.append(h);
    if (e.comment && e.kind !== "edit") {
      const c = document.createElement("div");
      c.className = "tk-ev-c"; c.textContent = e.comment;
      ev.append(c);
    }
    sec.append(ev);
  }
}

async function shotStrip(holder, d) {
  let sp = null;
  try { sp = await api().shot_pipeline(d.entity); } catch (e) { sp = null; }
  if (!sp || taskSel !== d.id || !holder.isConnected) { holder.remove(); return; }
  const h = document.createElement("div");
  h.className = "side-h";
  const kind = sp.kind === "asset" ? "Asset" : "Shot";
  // назву процесу — лише коли вона щось додає («Shot sh060 — Shot» нічого)
  h.textContent = kind + " " + sp.name + (sp.group ? " · " + sp.group : "") +
    (sp.process && sp.process.toLowerCase() !== kind.toLowerCase()
      ? " — " + sp.process : "");
  const flow = document.createElement("div");
  flow.className = "pipe";
  for (const s of sp.steps) {
    const t = s.task;
    const row = document.createElement("div");
    row.className = "pipe-step" + (t.id === d.id ? " me" : "");
    const nm = document.createElement("span");
    nm.className = "pipe-name"; nm.textContent = s.step;
    const who = document.createElement("span");
    who.className = "pipe-who";
    who.textContent = t.mine ? "you" : (t.assignees.join(", ") || "nobody yet");
    row.append(nm, t.waiting ? chip("Next", "st st-next")
                             : chip(t.status_name, "st st-" + t.status), who);
    if (t.id !== d.id) {
      row.title = "open this step's task";
      row.onclick = () => openTask(t.id);
    }
    flow.append(row);
  }
  for (const m of sp.missing) {
    const row = document.createElement("div");
    row.className = "pipe-step missing";
    row.title = "this step is in the process, but the shot does not have it yet";
    const nm = document.createElement("span");
    nm.className = "pipe-name"; nm.textContent = m;
    const who = document.createElement("span");
    who.className = "pipe-who"; who.textContent = "not set up yet";
    row.append(nm, who);
    flow.append(row);
  }
  holder.replaceChildren(h, flow);
}

// Відкрити в провіднику APSVN: теку — саму, файл — у його теці, виділеним.
async function goExplore(path, isDir) {
  showView("browse");
  await openDir(isDir ? path : parentOf(path));
  if (isDir || !brEntry(path)) return;
  brPick.clear(); brPick.add(path); brAnchor = path; brSel = path;
  syncPick();
  showSelection();
  const node = [...$("br-list").children].find(n => n.dataset.k === "e:" + path);
  if (node) node.scrollIntoView({ block: "nearest" });
}

// Файли в теці задачі — з тими самими «зайняти й відкрити», що в провіднику.
async function taskFiles(side, d) {
  const holder = document.createElement("div");
  holder.className = "side-sec";
  side.append(holder);
  let dir = null;
  try { dir = await api().browse(d.local); } catch (e) { dir = null; }
  if (!dir || taskSel !== d.id || !holder.isConnected) { holder.remove(); return; }
  const files = dir.entries.filter(e => e.kind === "file" && e.on_disk && e.openable);
  if (!files.length) { holder.remove(); return; }
  const h = document.createElement("div");
  h.className = "side-h"; h.textContent = "Files";
  holder.append(h);
  for (const it of files.slice(0, 8)) {
    const r = document.createElement("div");
    r.className = "side-l tk-file";
    const nm = document.createElement("span");
    nm.className = "tk-file-nm"; nm.textContent = it.name; nm.title = it.path;
    r.append(nm, mini(it.binary && !it.lock_mine ? (it.lock_owner ? "👁 Open" : "🔓 Open")
                                                 : "▶ Open", "",
                      () => openIt(it, () => loadTasks(true))));
    holder.append(r);
  }
  if (files.length > 8)
    holder.append(dimLine("…and " + (files.length - 8) + " more — see them in the Explorer"));
}

// Повернути на доробку (керівник): причина — найважливіше в цьому кроці.
async function sendBack(d) {
  const a = await ask({
    title: "Send “" + d.name + "” back?",
    lines: ["Tell the artist what needs fixing — it goes into the task in Kitsu."],
    input: { placeholder: "What needs fixing" },
    ok: "Send back", danger: true,
  });
  if (a.ok) moveTask(d, "retake", a.text);
}

async function moveTask(d, to, comment) {
  busy(true, "Updating the task…");
  let r = null, failed = null;
  try { r = await api().task_move(d.id, to, comment || ""); }
  catch (e) { failed = e; }
  busy(false);
  if (failed) return fail(failed);
  toast(r, 6000);
  await loadTasks(true);
  openTask(d.id);
}

async function sendToReview(d) {
  const lines = ["Your supervisor will look at it and either accept it or send " +
                 "it back with notes."];
  // Рецензент дивиться те, що на сервері. Нездане він не побачить — і
  // поверне задачу за роботу, яку людина насправді зробила.
  const dirty = unsubmittedUnder(d.local);
  if (dirty.length)
    lines.push({ text: (dirty.length === 1 ? "You have an unsubmitted change here"
                        : "You have " + dirty.length + " unsubmitted changes here") +
                       " — your supervisor will not see it. Submit first.", warn: true });
  const a = await ask({
    title: "Send “" + d.name + "” to review?",
    lines: lines,
    input: { placeholder: "A note for your supervisor (optional)" },
    ok: "Send to review",
  });
  if (a.ok) moveTask(d, "wfa", a.text);
}

// Обидві сторони конфлікту картинками — з диска (svn лишає поруч копію того,
// що приїхало від колеги), а сервер — лише якщо копії нема. Без картинок
// діалог той самий, що й був.
async function conflictPics(f, k) {
  if (k === "prop" || k === "moved") return null;
  let pv = null;
  try { pv = await api().conflict_previews(f.path); } catch (e) { pv = null; }
  if (!pv || (!pv.mine && !pv.theirs)) return null;
  const theirs = k === "tree" ? "The team’s — moved or deleted"
    : k === "obstructed" ? "The team’s file"
    : "Your colleague’s" + (pv.theirs_rev ? " — commit " + pv.theirs_rev : "");
  return [["Yours — on your disk now", pv.mine], [theirs, pv.theirs]];
}

$("tasks-web").onclick = () => api().open_web("mine").catch(e => fail(e));
$("tasks-board").onclick = () => api().open_web("board").catch(e => fail(e));

/* --- опитування: наступне лише після завершення попереднього ----------- */

function loop() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    if ($("busy").classList.contains("hidden") &&
        $("setup").classList.contains("hidden") && view !== "file") {
      try { await refresh(); } catch (e) { /* наступний оберт спробує ще */ }
    }
    loop();
  }, 10000);                          // локи чужих людей мають з’являтись швидко
}

// Ctrl+Enter (⌘+Enter на маку) у полі опису — те саме, що «Submit».
$("c-msg").addEventListener("keydown", ev => {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    if (!$("b-commit").disabled) $("b-commit").click();
  }
});

window.addEventListener("pywebviewready", () => {
  refresh();
  loop();
  api().drag_supported().then(v => {
    nativeDrag = !!v;
    if (brDir) renderDir(brDir);          // рядки перебудуються під свій жест
  }).catch(() => { nativeDrag = false; });
  // Задачі — власним, повільнішим кроком: вони змінюються рідко, а сервер
  // однаково пам'ятає список 40 с. Поки йде передача — не смикаємо.
  setInterval(() => {
    if (tasksOn() && $("busy").classList.contains("hidden")) loadTasks(false);
  }, 30000);
  // тихо, один раз: якщо нового немає — художник про це навіть не дізнається
  setTimeout(() => checkUpdate(true), 3000);
});
