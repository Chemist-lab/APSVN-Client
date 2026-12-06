# -*- coding: utf-8 -*-
"""APSVN — простий SVN-клієнт для художників (стиль Diversion).

Запуск: APSVN.exe (без консолі) або python app/app.py.

Рішення за результатами аудиту:
* жодного трейсбека в обличчя художнику — усі помилки або перекладені
  людською мовою в svn_client.humanize(), або лягають у error.log і
  показуються віконцем;
* state() ніколи не блокується за довгою операцією — повертає останній
  відомий стан із прапорцем busy, тож інтерфейс не «замерзає» на коміті;
* коміт бінарника без свого лока відхиляється до передачі гігабайтів —
  інакше людина чекала б годину, щоб отримати 423 Locked;
* закриття вікна під час передачі блокується.

Мультипроєктність:
* config.json тримає список проєктів І ДЗЕРКАЛО поточного у старих плоских
  ключах. Це не надмірність: README радить копіювати теку APSVN, тож на
  студії неминуче лежатимуть дві збірки на один %APPDATA%. Стара, не знаючи
  про "projects", працювала б з поточним проєктом і, перезаписавши документ,
  знищила б увесь список. З дзеркалом вона псує лише дзеркало;
* пароль у сховищі Windows ключується ПРОЄКТОМ, а не логіном: два проєкти з
  однаковим логіном і різними паролями інакше затирали б один одного, а
  повторні спроби з чужим паролем ще й блокували б обліковку на сервері;
* зламаний окремий проєкт (відпав мережевий диск) НЕ кидає людину в майстер
  підключення — інакше єдиною видимою кнопкою лишається «Підключити», і
  повернутися в робочий проєкт неможливо.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse

# залежності вендоряться в ./vendor — застосунок самодостатній, жодних
# pip install у художників. Теку застосунку додаємо явно, бо запуск із
# хвостовим "\" у шляху ламає стандартний sys.path[0].
# Тека з кодом і корінь установки — це тепер РІЗНІ речі: код в app/, а
# ui/, vendor/, runtime/ і svn/ лежать поруч із нею, на рівень вище.
CODE_DIR = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.dirname(CODE_DIR)
sys.path.insert(0, CODE_DIR)
sys.path.insert(0, os.path.join(APP_DIR, "vendor"))

# Єдиний модуль, який знає, під якою системою ми працюємо. Імпортується ДО
# всього іншого, бо CONF_DIR нижче вже питає в нього шлях.
import desktop  # noqa: E402

CONF_DIR = desktop.conf_dir("APSVN")
CONF = os.path.join(CONF_DIR, "config.json")
LOG = os.path.join(CONF_DIR, "error.log")
ACTIVITY = os.path.join(CONF_DIR, "apsvn.log")   # тихі фонові справи: що й коли


def activity(line):
    """Рядок у журнал фонових справ. Не більше мегабайта: старе — в .1.

    Шлях — від CONF_DIR у мить запису, а не від імпорту: тести переводять
    CONF_DIR у тимчасову теку, і їхні рядки інакше осідали б у справжньому
    журналі людини."""
    path = os.path.join(CONF_DIR, "apsvn.log")
    try:
        os.makedirs(CONF_DIR, exist_ok=True)
        if os.path.isfile(path) and os.path.getsize(path) > 1 << 20:
            os.replace(path, path + ".1")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("%s  %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), line))
    except OSError:
        pass


def human_size(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%d %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n /= 1024.0
RESCUE = os.path.join(CONF_DIR, "rescue")
# Номер версії — єдине місце на весь проєкт. Збірка бере його звідси,
# і оновлення порівнюватиме його з тим, що лежить на сервері.
VERSION = "1.1.0"

KEYRING_SERVICE = "APSVN"
FORMAT = 2


def fatal(title, text, exc=None):
    """Показати причину людині, а не мовчки померти під pythonw."""
    try:
        os.makedirs(CONF_DIR, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write("\n=== %s ===\n%s\n" % (title, exc or text))
    except Exception:
        pass
    desktop.message_box("APSVN — " + title,
                        "%s\n\nDetails: %s" % (text, LOG))
    sys.exit(1)


try:
    import keyring
    import webview
    import svn_client as sc
    import blender
    import explorer as ex
    import finder
    import meter
    import shellicon as si
    import updater as up
    import server_api as srv
except Exception:
    fatal("could not start",
          "Some parts of the application are missing. Most likely APSVN was "
          "copied without its vendor folder, or a different Python is "
          "installed.", traceback.format_exc())


_BROKEN_CODES = ("E155007", "E155036", "E155000")


def is_broken(e):
    """Чи означає помилка «проєкт зламаний», а не «щось не вийшло».

    За кодом, а не за українським підрядком: текст перекладу змінюється, і
    крихкий пошук по ньому тихо перестав би працювати.
    """
    raw = getattr(e, "raw", "") or ""
    return any(code in raw for code in _BROKEN_CODES)


def _mmss(sec):
    sec = int(round(sec))
    return "%ds" % sec if sec < 60 else "%dm %02ds" % (sec // 60, sec % 60)


def _bullets(items, cap=8):
    """Список для повідомлення — з обрізанням, щоб вікно не поїхало."""
    shown = ["  • " + str(i) for i in items[:cap]]
    if len(items) > cap:
        shown.append("  … and %d more" % (len(items) - cap))
    return "\n".join(shown)


def _thumb(full):
    """Картинка локального файлу — за ВМІСТОМ, а не за іменем.

    Копії, які svn лишає поруч при конфлікті, звуться «scene.blend.r12»: за
    розширенням їх не впізнати, а розбір заголовка впізнає. Нічого не кидає.
    """
    if not full or not os.path.isfile(full):
        return None
    try:
        import base64
        import blendthumb
        import imgthumb
        got = blendthumb.blend_thumbnail(full)
        if got:
            return "data:image/png;base64," + base64.b64encode(got[2]).decode("ascii")
        return imgthumb.preview_data_uri(full)
    except Exception:
        return None


def _placeholders(wc, send, st):
    """Заглушки на місці перенесеного, яке svn інакше не зможе назвати.

    Здача переносу мусить назвати і старе місце, а файлу там уже немає. Для
    імені, якого немає в кодовій сторінці Windows (апостроф U+02BC, кирилиця
    на англійській Windows), --targets тримається на 8.3-псевдонімі, а
    псевдонім Windows видає лише тому, що існує. Порожня заглушка його
    повертає — той самий прийом, що в svn_client.remove. Перевірено
    tests/exp_move.py: із заглушкою здача проходить, без неї — ні.
    """
    cp = sc._acp()
    made = []
    for x in send:
        f = st.get(x) or {}
        if not f.get("moved_to") or sc._fits(x, cp):
            continue
        full = os.path.join(wc, x.replace("/", os.sep))
        if os.path.exists(full):
            continue
        dest = os.path.join(wc, f["moved_to"].replace("/", os.sep))
        try:
            if os.path.isdir(dest):
                os.makedirs(full)
            else:
                open(full, "wb").close()
            made.append(full)
        except OSError:
            pass
    return made


def _drop_placeholders(made):
    """Після здачі заглушки лишаються на диску невідомими svn — прибираємо."""
    for full in made:
        try:
            if os.path.isdir(full):
                os.rmdir(full)
            elif os.path.isfile(full) and os.path.getsize(full) == 0:
                os.unlink(full)
        except OSError:
            pass


def project_id(url, wc):
    """Стабільний id: повторне підключення того самого проєкту не плодить
    записів і не губить збережений пароль."""
    key = (url or "").rstrip("/") + "|" + os.path.normcase(os.path.abspath(wc or ""))
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]


# Ім'я проєкту стає ім'ям теки: те, чого Windows у теках не терпить, — на «_»,
# зарезервовані імена пристроїв (CON, NUL, COM1…) — з «_» у кінці.
_BAD_IN_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_DEVICES = {"con", "prn", "aux", "nul"} | {"com%d" % i for i in range(1, 10)} | \
    {"lpt%d" % i for i in range(1, 10)}


_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
# Кольори теми студії (/api/v1/ → studio.theme), як їх описує сервер.
THEME_KEYS = ("primary", "on_primary", "accent_light", "accent_dark",
              "background", "on_background")


def look_of(hello):
    """/api/v1/ -> назва й тема студії; кожне поле — правильне або None.

    Лого — лише зі свого ж сервера, по шляху API (/…/api/v1/theme/logo?v=…):
    ніякої чужої адреси, куди пішов би пароль.
    """
    studio = hello.get("studio") if isinstance(hello.get("studio"), dict) else {}
    t = studio.get("theme") if isinstance(studio.get("theme"), dict) else {}
    colors = {k: (t[k].lower() if isinstance(t.get(k), str) and _HEX.match(t[k])
                  else None) for k in THEME_KEYS}
    logo = t.get("logo") if isinstance(t.get("logo"), str) else None
    if logo and not (logo.startswith("/") and not logo.startswith("//") and
                     logo.split("?")[0].endswith("/api/v1/theme/logo")):
        logo = None
    name = " ".join(str(studio.get("name") or "").split())[:60] or None
    return {"name": name, "colors": colors, "logo_url": logo}


def folder_name(name):
    """Ім'я проєкту -> ім'я його теки на диску, або None, якщо з нього теки не буде."""
    n = _BAD_IN_NAME.sub("_", str(name or "")).strip(" .")
    if not n:
        return None
    stem, dot, rest = n.partition(".")
    if stem.lower() in _DEVICES:               # NUL.txt — теж пристрій
        n = stem + "_" + dot + rest
    return n


def _blank():
    return {"format": FORMAT, "projects": [], "current": None}


def load_conf():
    """Прочитати конфіг, розрізняючи «немає» і «побився»."""
    for path in (CONF, CONF + ".bak"):
        try:
            with open(path, encoding="utf-8") as fh:
                c = json.load(fh)
        except FileNotFoundError:
            continue
        except Exception:
            # побитий файл не викидаємо: з нього ще можна витягти проєкти
            try:
                os.replace(path, path + ".broken-" + time.strftime("%Y%m%d-%H%M%S"))
            except OSError:
                pass
            continue
        if not isinstance(c, dict):
            continue
        return migrate(c)
    return _blank()


def migrate(c):
    """Старий плоский конфіг -> список проєктів. Ідемпотентно."""
    if isinstance(c.get("projects"), list) and c["projects"]:
        c.setdefault("format", FORMAT)
        ids = [p.get("id") for p in c["projects"]]
        if c.get("current") not in ids:
            c["current"] = ids[0] if ids else None
        return c
    if c.get("wc") and c.get("url"):
        pid = project_id(c["url"], c["wc"])
        return {"format": FORMAT, "current": pid, "projects": [{
            "id": pid, "name": c.get("name") or
            c["url"].rstrip("/").split("/")[-1],
            "wc": c["wc"], "url": c["url"],
            "username": c.get("username") or "",
        }]}
    return _blank()


def save_conf(c, dropped=None):
    """Атомарно, з fsync і резервною копією.

    Без fsync перейменування на NTFS фіксується раніше за дані: після зникнення
    живлення лишався б config.json нульової довжини. Раніше ціною була одна
    тека, тепер — увесь список проєктів.

    dropped — id, які щойно прибрали. Без цього злиття з диском воскрешало б
    їх назад, і кнопка «Прибрати зі списку» тихо нічого не робила.
    """
    os.makedirs(CONF_DIR, exist_ok=True)
    # інше вікно APSVN могло додати проєкт, поки ми думали — не затираємо його
    try:
        with open(CONF, encoding="utf-8") as fh:
            disk = json.load(fh)
        known = {p["id"] for p in c.get("projects", [])} | set(dropped or ())
        for p in disk.get("projects", []):
            if isinstance(p, dict) and p.get("id") and p["id"] not in known:
                c["projects"].append(p)
    except Exception:
        pass

    cur = next((p for p in c.get("projects", []) if p["id"] == c.get("current")),
               None)
    doc = dict(c)
    doc["format"] = FORMAT
    # дзеркало для старих збірок APSVN на цій же машині
    for k in ("wc", "url", "username", "name"):
        doc[k] = (cur or {}).get(k)

    try:
        if os.path.isfile(CONF):
            shutil.copyfile(CONF, CONF + ".bak")
    except OSError:
        pass
    tmp = CONF + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, CONF)


class Api:
    def __init__(self):
        self.conf = load_conf()
        self._lock = threading.Lock()
        self.busy = threading.Event()      # триває довга операція
        self._prog = None                  # поступ поточної передачі
        self._last = {}                    # кеш стану ПО ПРОЄКТАХ
        self._srv = {}                     # що вміє сервер — по проєктах
        self._tasks = {}                   # задачі — по проєктах
        self._kitsu = {}                   # адреси в Kitsu — по проєктах
        self._index = {}                   # пошук: обхід диска — по проєктах
        self._tidying = set()              # прибирання .svn/pristine, що вже йде
        self._tidied = {}                  # останнє прибирання — по проєктах
        self._logv = {}                    # пошук: журнал зі шляхами — по проєктах
        self._versions = {}                # версії файлу з ключами вмісту
        self._img = srv.ImageCache()       # прев'ю з сервера
        self._memo = {}                    # (проєкт, що) -> (коли, відповідь)
        self._head = 0                     # скільки разів був «Get latest»
        sc.ensure_config(CONF_DIR)

    # --- проєкти ---
    @property
    def projects(self):
        return self.conf.get("projects", [])

    def _proj(self, pid=None):
        pid = pid or self.conf.get("current")
        for p in self.projects:
            if p["id"] == pid:
                return p
        return self.projects[0] if self.projects else None

    @property
    def c(self):
        """Поточний проєкт. Назва збережена заради сумісності з тестами."""
        return self._proj() or {}

    def _creds(self, p=None):
        p = p or self._proj()
        if not p:
            return None, None
        u = p.get("username")
        pw = None
        for key in ("proj:" + p["id"], u):
            if not key:
                continue
            try:
                pw = keyring.get_password(KEYRING_SERVICE, key)
            except Exception:
                pw = None
            if pw:
                break            # старий ключ лишаємо як запасний назавжди
        return u, pw

    def _wc(self):
        p = self._proj()
        if not p or not p.get("wc") or not os.path.isdir(p["wc"]):
            raise sc.SvnError("The project folder is not available right now.")
        return p["wc"]

    def _take(self, why, patience):
        """Узяти замок дій: зачекати, поки його тримає КОРОТКЕ читання, але
        не ставати в чергу за довгою дією.

        Замок тримає не лише передача. Кожні 10 с state() звіряється з
        сервером (`svn status -u` по мережі) і тримає його, поки мережа
        відповідає. Раніше замок тут не чекали зовсім — і «Get latest»,
        натиснутий посеред фонової звірки, казав «Please wait» і не робив
        нічого: людина бачила старий стан, «інтерфейс не оновлюється».
        tests/test_refresh.py відтворює це без удачі.

        А ось за довгою дією (передача, здача) чекати немає сенсу: це хвилини,
        і друга дія в черзі за нею була б сюрпризом. Прапорець busy
        відрізняє одне від другого, і його перевіряємо щоразу, поки чекаємо, —
        передача могла початися, поки ми стояли.
        """
        deadline = time.monotonic() + patience
        while True:
            if self.busy.is_set():
                raise sc.SvnError(why)
            if self._lock.acquire(timeout=0.2):
                if self.busy.is_set():            # хтось устиг між перевірками
                    self._lock.release()
                    raise sc.SvnError(why)
                return
            if time.monotonic() > deadline:
                raise sc.SvnError(why)

    def _guard(self, fn, *a, **kw):
        """Довга операція: одна одночасно, з прапорцем зайнятості."""
        self._take("Please wait — the previous action is still running.", 120)
        self.busy.set()
        self._prog = None
        try:
            return fn(*a, **kw)
        finally:
            self._prog = None
            # Довга дія (оновлення, здача, перенос) могла змінити і файли на
            # диску, і журнал: пам'ять пошуку після неї застаріла.
            self._index.clear()
            self._logv.clear()
            self.busy.clear()
            self._lock.release()

    def _reading(self, fn, *a, **kw):
        """Читання з копії (вміст коміту, історія файлу) — під замком, щоб не
        перетнутися з передачею, але БЕЗ прапорця «іде передача». Інакше
        секундне читання історії вдавало б довгу дію, і натиснутий у ту мить
        «Get latest» знову отримав би відмову замість оновлення."""
        self._take("Please wait — a transfer is in progress.", 60)
        try:
            return fn(*a, **kw)
        finally:
            self._lock.release()

    def progress(self):
        """Поступ передачі. НЕ бере замок — інакше поки йде передача, ми не
        могли б про неї нічого розповісти."""
        return self._prog

    # --- дрібні налаштування інтерфейсу ---
    def set_pref(self, key, value):
        """«Більше не питати» і подібне.

        Зберігаємо в config.json, а не в localStorage вебвʼю: pywebview щоразу
        піднімає свій сервер на НОВОМУ порту, тож сховище браузера прив'язане
        до порту й помирає разом із ним.
        """
        self.conf.setdefault("prefs", {})[str(key)] = bool(value)
        save_conf(self.conf)
        return True

    def prefs(self):
        return self.conf.get("prefs", {})

    def open_link(self, url):
        """Відкрити посилання в браузері — ЛИШЕ наше власне.

        Адреса сюди приходить із відповіді GitHub, тобто зовні. Відкривати
        будь-що, що прийшло по мережі, означало б віддати чужому
        серверу право запускати що завгодно на машині художника.
        Перевірка в один рядок, ціна помилки — неприємна.
        """
        u = str(url or "")
        if not u.startswith("https://github.com/" + up.REPO):
            return False
        return desktop.open_path(u)

    # --- оновлення самої програми ---
    def check_update(self):
        """Що є на сервері. Ніколи не кидає — інтерфейс сам вирішує, як сказати."""
        return up.check(VERSION)

    def do_update_app(self):
        """Завантажити нову збірку, розкласти поруч і передати підміну назовні.

        Програма не може замінити сама себе на ходу: Windows тримає файли, які
        зараз виконуються, а серед них і python, яким ми працюємо. Тож тут ми
        доводимо справу до «все готове й перевірене», запускаємо окремий
        сценарій — і виходимо. Він дочекається, поки нас не стане, і аж тоді
        поміняє теки.

        Повертає текст для останнього вікна перед закриттям.
        """
        if self.busy.is_set():
            raise sc.SvnError("A transfer is in progress \u2014 finish it first")

        info = up.check(VERSION)
        if info.get("state") != "ok":
            raise sc.SvnError("Could not reach the update server")
        if not info.get("newer"):
            return "You already have the newest version"
        if not info.get("download"):
            raise sc.SvnError("This release has no build for your system")

        work = up.work_dir()
        os.makedirs(work, exist_ok=True)
        zip_path = os.path.join(work, info["name"])

        # Поступ тим самим каналом, що й передача файлів: художник уже знає
        # цю смужку, вигадувати для оновлення другу немає сенсу.
        def on_bytes(got, total):
            self._prog = {"phase": "files", "kind": "download",
                          "done": got >> 20, "total": (total or 0) >> 20,
                          "pct": int(got * 100 / total) if total else None,
                          "name": info["name"]}

        self.busy.set()
        try:
            up.download(info["download"], zip_path, size=info.get("size"),
                        progress=on_bytes)
            staged = up.stage(zip_path, os.path.join(work, "staged"))
        finally:
            self.busy.clear()
            self._prog = None

        # На маку підміняється .app цілком: код у ньому лише частина, поруч
        # лежать свій Python і свій svn, а зверху підпис. Раніше тут стояв
        # APP_DIR — тобто Contents/Resources, — і оновлення підмінило б саму
        # теку з кодом усередині старого bundle. Заразом це робить правильним
        # і `open` у сценарії підміни: відкрити можна .app, а не теку.
        install = desktop.app_bundle(APP_DIR) or APP_DIR
        relaunch = up.relaunch_target(staged, install)
        script = up.write_swap_script(work, staged, install, os.getpid(),
                                      relaunch)
        self._pending_update = script
        return ("APSVN %s is ready. The program will close and reopen by "
                "itself \u2014 give it a moment." % info["want"])

    def finish_update(self):
        """Запустити підміну й закритися. Кличеться інтерфейсом ОСТАННІМ."""
        script = getattr(self, "_pending_update", None)
        if not script:
            return False
        up.launch_detached(script)
        global _updating
        _updating = True                # щоб _on_closing не заважав
        try:
            window.destroy()
        except Exception:
            os._exit(0)
        return True

    def icons(self, exts):
        """Іконки типів файлів — беремо з Windows, а не возимо з собою.

        Інтерфейс сам каже, які розширення йому трапились: перелічувати їх тут
        наперед означало б або тягнути іконки, яких ніхто не побачить, або
        забути чиєсь розширення. Порожня відповідь на розширення — нормально,
        інтерфейс лишає свій значок.
        """
        try:
            return si.icons(exts)
        except Exception:
            return {}

    # --- сервер студії: задачі, прев'ю, залежності ---------------------------
    #
    # Усе тут — ДОПОВНЕННЯ до svn, а не його частина. Тому:
    # * жоден із цих викликів не бере self._lock — картинка не має чекати, поки
    #   доїде коміт, а задача — поки скачається проєкт;
    # * svn тут не кличеться, поки йде передача: svn поруч зі svn на тій самій
    #   копії впирається в її замок, і _run кинувся б «лагодити» її посеред
    #   чужої операції. Потрібне про копію береться з останнього state();
    # * помилка сервера не стає помилкою програми. Немає сервера — немає
    #   картинок і задач, а все інше працює, як працювало.

    def _where(self, p=None):
        """(де API, з якої теки сховища знято копію).

        None — сервер цього проєкту не svn-native, і питати нема кого.
        False — поки невідомо (копію ще не читали, а зараз іде передача).
        """
        p = p or self._proj()
        if not p:
            return None
        info = (self._last.get(p["id"]) or {}).get("info")
        if not info:
            if self.busy.is_set() or not p.get("wc") or \
                    not os.path.isdir(p["wc"]):
                return False
            try:
                info = sc.info(p["wc"])
            except sc.SvnError:
                return False
        root, url = info.get("root") or "", info.get("url") or ""
        loc = srv.locate(root)
        if loc is None:
            return None
        rel = urllib.parse.unquote(url[len(root):]).strip("/") \
            if url.startswith(root) else ""
        return loc, ("/" + rel) if rel else ""

    def _client(self, p=None):
        p = p or self._proj()
        w = self._where(p)
        if not w:
            return None, ""
        u, pw = self._creds(p)
        return srv.Client(w[0], u, pw), w[1]

    def server_status(self, force=False):
        """Що вміє сервер поточного проєкту.

        Відповідь пам'ятаємо: успіх — на 10 хвилин, невдачу — на хвилину, а
        відмову в паролі — на п'ять. Питати щоразу нема сенсу, а після
        невдачі тим паче: хибний пароль, повторений щодесять секунд, сервер
        сприйме як підбір і зачинить вхід (429) — і вже для всього.
        """
        p = self._proj()
        if not p:
            return {"ok": False}
        memo = self._srv.get(p["id"])
        if memo and not force and time.time() < memo["until"]:
            return memo["out"]
        w = self._where(p)
        if w is False:
            return {"ok": False, "why": "later"}      # не пам'ятаємо — це мить
        if w is None:
            out, ttl = {"ok": False, "why": "none"}, 600
        else:
            u, pw = self._creds(p)
            client = srv.Client(w[0], u, pw)
            try:
                h = client.hello()
                eps = [str(e) for e in (h.get("endpoints") or [])]
                out = {"ok": True, "me": h.get("user") or u,
                       "admin": bool(h.get("admin")),
                       # старий образ сервера вмів прев'ю, але не задачі
                       "tasks": any(e.rstrip("/").endswith("/tasks") for e in eps),
                       "shots": any(e.rstrip("/").endswith("/shots") for e in eps),
                       "repo": client.where.repo,
                       # стартові файли шотів — /templates у корені проєкту;
                       # None, якщо копію знято з підтеки й її тут не видно
                       "templates": srv.local_path(w[1], "/templates")}
                ttl = 600
                # Версія Blender'а (див. blender.py): студійна — у /api/v1/
                # (панель, Templates → «Blender version»), але проєкт може
                # мати свою (властивість altpicture:blender на корені репо) —
                # тоді діє вона. Яка діє саме тут, каже /repos/<repo>; старий
                # сервер цієї точки не має (404) — тоді лише студійна.
                studio = h.get("studio") if isinstance(h.get("studio"), dict) else {}
                out["blender_studio"] = blender.parse_version(studio.get("blender"))
                out["blender"], out["blender_pinned"] = out["blender_studio"], False
                try:
                    info = client.repo_info()
                    out["blender"] = blender.parse_version(info.get("blender"))
                    out["blender_pinned"] = bool(out["blender"] and
                                                 info.get("blender_pinned"))
                except srv.ApiError as e:
                    if e.code != 404:
                        # не старий сервер, а збій: краще остання відома
                        # версія проєкту, ніж студійна замість його власної
                        out["blender"] = p.get("studio_blender", out["blender"])
                        out["blender_pinned"] = bool(p.get("blender_pinned"))
                        ttl = 60
                out["admin_page"] = (w[0].api.rsplit("/api/", 1)[0] + "/admin/"
                                     if out["admin"] else None)
                # Тема студії (назва, кольори, лого) — див. studio_look.
                self._keep_look(p, look_of(h), client)
                # Пам'ятаємо в проєкті: без мережі теж має відкриватися та
                # сама версія, а не будь-яка.
                if (p.get("studio_blender"), bool(p.get("blender_pinned"))) != \
                        (out["blender"], out["blender_pinned"]):
                    p["studio_blender"] = out["blender"]
                    p["blender_pinned"] = out["blender_pinned"]
                    save_conf(self.conf)
            except srv.ApiError as e:
                out = {"ok": False, "why": "error", "error": str(e),
                       "code": e.code}
                ttl = 300 if e.code in (401, 429) else 60
        self._srv[p["id"]] = {"out": out, "until": time.time() + ttl}
        return out

    def _task_view(self, t, prefix, me, wc):
        """Задача з сервера -> те, що треба інтерфейсу, з шляхом у копії."""
        local = srv.local_path(prefix, t.get("path"))
        status = t.get("status") or ""
        people = [str(x) for x in (t.get("assignees") or [])]
        mine = bool(me) and me in people
        full = (os.path.join(wc, local.replace("/", os.sep))
                if (wc and local is not None) else None)
        # Крок, до якого ще не дійшла черга (Animation, поки Blocking не
        # прийняли): не робота на зараз, а «наступне». Кнопок йому немає —
        # сервер однаково відповів би 403.
        later = srv.waiting(t)
        return {
            "kind": t.get("kind") or "", "sequence": t.get("sequence") or "",
            "entity": t.get("entity"), "step": t.get("step"),
            "waiting_for": [str(x) for x in (t.get("waiting_for") or [])],
            "waiting": later,
            "id": t.get("id"), "path": t.get("path"), "local": local,
            "name": t.get("name") or (t.get("path") or "").rsplit("/", 1)[-1],
            "type": t.get("type") or "", "status": status,
            "status_name": t.get("status_name") or
            srv.STATUS_NAMES.get(status, status),
            "assignees": people, "mine": mine,
            "due": t.get("due"), "overdue": bool(t.get("overdue")),
            "updated": t.get("updated"), "gone": bool(t.get("gone")),
            "is_dir": bool(full and os.path.isdir(full)),
            "on_disk": bool(full and os.path.isfile(full)),
            "binary": bool(local) and local.lower().endswith(sc.BINARY_EXT),
            "openable": bool(local) and local.lower().endswith(ex.OPENABLE),
            # лише ті кроки, які виконавцю дозволені; решта — справа керівника,
            # і кнопка, що завжди відповідає 403, людину лише дратує
            "moves": [to for to in ("wip", "wfa")
                      if mine and not later and (status, to) in srv.ARTIST_MOVES],
        }

    def tasks_overview(self, force=False):
        """Усі задачі проєкту: мої — для вкладки, чужі — для позначок.

        Чужі теж потрібні: «цей файл призначено olena» людина має бачити ДО
        того, як спробує його зайняти, а не з відмови сервера. І завершені
        теж: сервер вирішує «чий файл» за найближчим рівнем задач, і прийнята
        задача на самому файлі робить його нічиїм, хоч над ним і висить задача
        на теці шоту (див. server_api.owners). Без завершених ми показували б
        «olena» на файлі, який уже може здати будь-хто.
        """
        p = self._proj()
        if not p:
            return {"ok": False, "tasks": []}
        memo = self._tasks.get(p["id"])
        if memo and not force and time.time() - memo["at"] < 40:
            return memo["out"]
        s = self.server_status()
        if not s.get("ok") or not s.get("tasks"):
            return {"ok": False, "tasks": [], "off": True,
                    "error": s.get("error")}
        client, prefix = self._client(p)
        if client is None:
            return {"ok": False, "tasks": [], "error": srv.OFFLINE}
        try:
            got = client.tasks()
        except srv.ApiError as e:
            # Останній відомий список лишається: позначки «призначено колезі»
            # на хвилину застарілі кращі, ніж зниклі посеред роботи.
            stale = dict((memo or {}).get("out") or {"tasks": []})
            stale.update(ok=False, error=str(e))
            return stale
        me = s.get("me") or p.get("username")
        tasks = [self._task_view(t, prefix, me, p.get("wc"))
                 for t in got.get("tasks") or []]
        # Адреси в Kitsu лишаються ТУТ: інтерфейсу — лише «чи є куди вести».
        links = srv.kitsu_links(got.get("tasks") or [])
        self._kitsu[p["id"]] = {"on": bool(got.get("kitsu")), "links": links}
        out = {"ok": True, "me": me, "tasks": tasks, "kitsu": bool(links)}
        self._tasks[p["id"]] = {"at": time.time(), "out": out}
        return out

    def _tasks_stale(self):
        """Наступний tasks_overview() має спитати сервер — але список не губимо.

        Не pop: якщо сервер зникне саме після зміни статусу, запасним лишиться
        останній відомий список, і позначки «призначено колезі» не щезнуть
        посеред роботи. Перевірено test_server.py саме таким обривом.
        """
        memo = self._tasks.get(self.c.get("id"))
        if memo:
            memo["at"] = 0
        self._memo.pop((self.c.get("id"), "shots"), None)   # статуси в шотах теж

    def _remembered(self, what, ttl, fetch):
        """Відповідь сервера, пам'ятана ttl секунд — по проєктах."""
        key = (self.c.get("id"), what)
        got = self._memo.get(key)
        if got and time.time() - got[0] < ttl:
            return got[1]
        value = fetch()
        self._memo[key] = (time.time(), value)
        return value

    def shot_pipeline(self, entity):
        """Шот задачі — кроки процесу по черзі: хто на якому і в якому статусі.

        Художникові це відповідь на «чий я наступний і хто після мене»: у
        Blocking — olena, на перевірці; Animation — ти, чекаєш на неї;
        Assembly — taras. Порядок кроків береться з процесу (його правлять
        на сервері — і вже створені шоти живуть за новим порядком), тож
        кроки сортуємо за процесом, а не за задачами. None — шоту немає або
        сервер не відповів: панель задачі просто обходиться без смуги.
        """
        s = self.server_status()
        client, prefix = self._client()
        if client is None or not s.get("ok") or entity in (None, ""):
            return None
        try:
            shots = self._remembered("shots", 40, client.shots).get("shots") or []
            procs = self._remembered("processes", 600,
                                     client.processes).get("processes") or []
        except srv.ApiError:
            return None
        shot = next((x for x in shots if x.get("id") == entity), None)
        if shot is None:
            return None
        proc = next((x for x in procs if x.get("name") == shot.get("process")), None)
        order = {st.get("id"): (i, st.get("name"))
                 for i, st in enumerate((proc or {}).get("steps") or [])}
        p = self._proj()
        rows = []
        for t in shot.get("tasks") or []:
            pos, name = order.get(t.get("step"), (999, t.get("type") or "task"))
            view = self._task_view(t, prefix, s.get("me"), p.get("wc"))
            rows.append((pos, view.get("id") or 0, {"step": name, "task": view}))
        rows.sort(key=lambda r: (r[0], r[1]))
        return {"name": shot.get("name"), "group": shot.get("group"),
                "kind": shot.get("kind"), "process": shot.get("process"),
                "folder": srv.local_path(prefix, shot["folder"])
                if shot.get("folder") else None,
                "steps": [r[2] for r in rows],
                "missing": [str(m) for m in shot.get("missing_steps") or []]}

    def tasks_done(self):
        """Мої завершені задачі — лише на вимогу, списком не більше 50."""
        s = self.server_status()
        client, prefix = self._client()
        if client is None or not s.get("ok"):
            raise sc.SvnError(s.get("error") or srv.OFFLINE)
        try:
            got = client.tasks(mine=True, status=["done"])
        except srv.ApiError as e:
            raise sc.SvnError(str(e))
        p = self._proj()
        rows = [self._task_view(t, prefix, s.get("me"), p.get("wc"))
                for t in got.get("tasks") or []]
        return rows[:50]

    def task_detail(self, task_id):
        """Задача зі стрічкою подій і картинкою файлу."""
        s = self.server_status()
        client, prefix = self._client()
        if client is None or not s.get("ok"):
            raise sc.SvnError(s.get("error") or srv.OFFLINE)
        try:
            got = client.task(task_id)
        except srv.ApiError as e:
            raise sc.SvnError(str(e))
        t = got.get("task") or {}
        p = self._proj()
        view = self._task_view(t, prefix, s.get("me"), p.get("wc"))
        view["kitsu"] = bool(srv.kitsu_task(t.get("url")))
        view["supervisor"] = bool(got.get("supervisor"))
        view["created_by"] = t.get("created_by")
        # Що ЦЯ людина може з цією задачею, сервер тепер каже сам (права
        # Kitsu: керівник — будь-який статус будь-якої задачі, художник — лише
        # у своїй). Беремо його відповідь, а не власне правило: задачі тепер
        # бачать усі в проєкті, і вгадувати на чужих — означало б кнопки, що
        # відмовляють. Старий сервер цього поля не має — тоді як і було.
        told = t.get("moves")
        if isinstance(told, list):
            ok = [m for m in told if isinstance(m, dict) and m.get("key")]
            view["moves"] = [str(m["key"]) for m in ok]
            view["move_names"] = {str(m["key"]): str(m.get("name") or m["key"])
                                  for m in ok}
            view["linked"] = bool(got.get("linked"))
            # коментар у Kitsu — лише виконавець або керівник, і лише той, кого
            # зіставлено з людиною Kitsu (інакше не знати, від чийого імені)
            view["can_comment"] = view["linked"] and (view["mine"] or
                                                      view["supervisor"])
        else:
            view["move_names"] = {}
            view["linked"] = True
            view["can_comment"] = True
        # новіші зверху — як у стрічці, яку людина гортає вниз у минуле
        view["events"] = [{k: e.get(k) for k in ("at", "user", "kind", "old",
                                                 "new", "comment", "rev")}
                          for e in reversed(t.get("events") or [])][:200]
        view["preview"] = None
        if not view["is_dir"] and (t.get("path") or "").lower().endswith(
                srv.PREVIEWABLE):
            view["preview"] = self._preview(client, t["path"], None)
        return view

    def task_move(self, task_id, status, comment=""):
        """Новий статус задачі. Правила перевіряє сервер; 403 — це правило.

        Ключ не звіряємо з нашими п'ятьма: у Kitsu бувають і свої статуси
        (Ready, Approved…), і який із них можна, каже сервер. Лише форма
        ключа — щоб у запит не пішло казна-що.
        """
        if not re.match(r"^[A-Za-z0-9_.-]{1,40}$", str(status or "")):
            raise sc.SvnError("Unknown status")
        client, _ = self._client()
        if client is None:
            raise sc.SvnError(srv.OFFLINE)
        try:
            got = client.set_status(task_id, status, (comment or "").strip())
        except srv.ApiError as e:
            # «Moving to Done is up to a supervisor.» — пояснення від сервера,
            # і воно заслуговує вікна, а не тосту
            raise (sc.RuleError(str(e)) if e.code == 403 else sc.SvnError(str(e)))
        self._tasks_stale()
        t = got.get("task") or {}
        return "“%s” — %s now." % (t.get("name") or "The task",
                                   t.get("status_name") or
                                   srv.STATUS_NAMES.get(status, status))

    def task_comment(self, task_id, text):
        text = (text or "").strip()
        if not text:
            raise sc.SvnError("Write something first")
        client, _ = self._client()
        if client is None:
            raise sc.SvnError(srv.OFFLINE)
        try:
            client.comment(task_id, text)
        except srv.ApiError as e:
            raise sc.SvnError(str(e))
        return "Comment added"

    def open_web(self, kind, path=None):
        """Сторінка на сайті студії — збирається ТУТ, а не приходить ззовні.

        Інтерфейс каже лише «що» (файл, мої задачі, дошка) і шлях у копії;
        адресу складаємо самі з адреси проєкту. Так інтерфейс не може
        попросити відкрити будь-що, і нічого чужого в браузер не потрапить.
        """
        if kind in ("task", "mine", "board"):
            url = self._kitsu_page(kind, path)
            if url:
                if not desktop.open_path(url):
                    raise sc.SvnError("Could not open the browser")
                return True
        w = self._where()
        if not w:
            raise sc.SvnError("This project’s server has no website.")
        loc, prefix = w
        repo = urllib.parse.quote(loc.repo, safe="")
        if kind == "mine":
            url = loc.web + "mine"
        elif kind == "board":
            url = loc.web + repo + "/tasks/"
        elif kind in ("file", "repo"):
            # file — шлях у копії; repo — шлях від кореня сховища (задача на
            # гілці, якої в копії немає, теж має сторінку)
            rp = (srv.repo_path(prefix, path or "") if kind == "file"
                  else "/" + str(path or "").strip("/")).strip("/")
            if ".." in rp.split("/"):
                raise sc.SvnError("Unknown page")
            url = loc.web + repo + "/tree/" + urllib.parse.quote(rp, safe="/")
        else:
            raise sc.SvnError("Unknown page")
        if not desktop.open_path(url):
            raise sc.SvnError("Could not open the browser")
        return True

    def _kitsu_page(self, kind, task_id=None):
        """Сторінка в Kitsu: задача, «My Tasks» чи постановка проєкту.

        Задачі тепер живуть у Kitsu, і сторінок задач на сайті студії більше
        немає. Адресу складаємо з посилань сервера на задачі (server_api.
        kitsu_links) — інтерфейс, як і раніше, каже лише «що». None — сервер
        без Kitsu (старий): тоді сторінки сайту студії, як було.
        """
        pid = self.c.get("id")
        if pid not in self._kitsu:
            self.tasks_overview()
        k = self._kitsu.get(pid) or {}
        links = k.get("links")
        if kind == "task":
            try:
                tid = int(task_id)
            except (TypeError, ValueError):
                raise sc.SvnError("Unknown page")
            url = (links or {}).get("tasks", {}).get(tid)
            if url is None:
                client, _ = self._client()
                if client is None:
                    raise sc.SvnError(srv.OFFLINE)
                try:
                    got = client.task(tid).get("task") or {}
                except srv.ApiError as e:
                    raise sc.SvnError(str(e))
                parts = srv.kitsu_task(got.get("url"))
                if not parts:
                    raise sc.SvnError("This task has no page in Kitsu.")
                url = "%s/productions/%s/%s/tasks/%s" % parts
            return url
        if links:
            return links[kind]
        if not k.get("on"):
            return None
        # Kitsu є, а задач у проєкті ще немає: адресу Kitsu знаємо з задач
        # інших проєктів — тоді «мої задачі» там, а замість постановки —
        # відкриті постановки (/productions у Kitsu — лише для адмінів).
        client, _ = self._client()
        other = None
        if client is not None:
            try:
                other = srv.kitsu_links(client.tasks(all_repos=True).get("tasks") or [])
            except srv.ApiError:
                other = None
        if not other:
            raise sc.SvnError("There are no tasks in Kitsu yet, so APSVN does not "
                              "know where Kitsu is.")
        return other["mine"] if kind == "mine" else other["base"] + "/open-productions"

    # --- картинки з сервера ---
    def _preview(self, client, rpath, rev):
        """data:URI картинки файлу на ревізії (None — остання), або None.

        Готове пам'ятаємо: вміст на ревізії не змінюється ніколи. «Остання» —
        змінюється, тож її ключ живе хвилину. Відсутність картинки не
        запам'ятовуємо зовсім: «готується» за хвилину стане готовою.
        """
        # «Остання» версія живе хвилину — або до наступного «Get latest»
        # (_head): після нього найновіша вже інша, і стара картинка збрехала б.
        stamp = rev if rev is not None else "head-%d-%d" % (self._head,
                                                            time.time() // 60)
        key = ("p", client.where.api, client.where.repo, rpath, stamp)
        if self._img.has(key):
            return self._img.get(key)
        got = client.preview(rpath, rev)
        uri = srv.data_uri(*got) if got else None
        if uri:
            self._img.put(key, uri)
        return uri

    def _blob(self, client, key, link):
        """Картинка за ключем вмісту — однакова для всіх версій з тим вмістом."""
        ck = ("b", client.where.api, key)
        if self._img.has(ck):
            return self._img.get(ck)
        got = client.blob(link)
        uri = srv.data_uri(*got) if got else None
        if uri:
            self._img.put(ck, uri)
        return uri

    def previews(self, items):
        """Картинки файлів із сервера: {"шлях@ревізія": data:URI або None}.

        Для того, чого ще немає на диску, для файлів у коміті з історії, для
        старих версій. Нічого не кидає: картинка — прикраса, і її відсутність
        не варта повідомлення.
        """
        out = {}
        if not self.server_status().get("ok"):
            return out
        client, prefix = self._client()
        if client is None:
            return out
        want = []
        for it in (items or [])[:80]:
            path = str((it or {}).get("path") or "")
            rev = it.get("rev")
            try:
                rev = int(rev) if rev not in (None, "") else None
            except (TypeError, ValueError):
                rev = None
            if path.lower().endswith(srv.PREVIEWABLE):
                want.append((path, rev))
        got = srv.fetch_all(
            lambda pr: self._preview(client, srv.repo_path(prefix, pr[0]), pr[1]),
            want)
        for (path, rev), uri in zip(want, got):
            out["%s@%s" % (path, "" if rev is None else rev)] = uri
        return out

    def file_versions(self, path):
        """Картинки версій файлу для «What happened to …» — за ревізіями.

        Сервер сам іде крізь перейменування і дає ключ вмісту кожної версії;
        однаковий вміст (тег, переїзд) — одна картинка, і качаємо її раз.
        """
        if not self.server_status().get("ok"):
            return {"ok": False}
        client, prefix = self._client()
        if client is None:
            return {"ok": False}
        try:
            got = client.versions(srv.repo_path(prefix, path), limit=40)
        except srv.ApiError as e:
            return {"ok": False, "error": str(e)}
        vs = got.get("versions") or []
        self._versions[(self.c.get("id"), path)] = {
            v["key"]: v.get("rev") for v in reversed(vs) if v.get("key")}
        links = {}
        for v in vs:
            pv = v.get("preview") or {}
            if pv.get("state") == "ok" and pv.get("url") and v.get("key"):
                links.setdefault(v["key"], pv["url"])
        keys = list(links)[:24]
        uris = srv.fetch_all(lambda k: self._blob(client, k, links[k]), keys)
        by_key = dict(zip(keys, uris))
        return {"ok": True, "versions": {
            str(v.get("rev")): {"preview": by_key.get(v.get("key")),
                                "state": (v.get("preview") or {}).get("state")}
            for v in vs}}

    def which_version(self, path):
        """Яка з версій лежить у людини на диску — за SHA-1, нічого не качаючи.

        Потрібно тоді, коли svn цього не скаже: файл змінено (скажімо, людина
        щойно повернула стару версію і ще не здала), а вміст збігається з
        однією з версій. Читає файл цілком, тож лише на вимогу.
        """
        known = self._versions.get((self.c.get("id"), path))
        if not known:
            return None
        full = ex.inside(self._wc(), path)
        if not os.path.isfile(full):
            return None
        try:
            key = srv.content_key(full)
        except OSError:
            return None
        return {"rev": known.get(key)}

    def file_links(self, path):
        """Що сцена тягне за собою і хто використовує файл — для провідника."""
        if not self.server_status().get("ok"):
            return {"ok": False}
        client, prefix = self._client()
        if client is None:
            return {"ok": False}
        rp = srv.repo_path(prefix, path)
        low = path.lower()
        out = {"ok": True}
        if low.endswith(".blend"):
            try:
                out["deps"] = self._deps_view(client.deps(rp, recursive=True),
                                              prefix)
            except srv.ApiError as e:
                out["deps"] = {"state": "error", "note": str(e)}
        if low.endswith(srv.USABLE):
            try:
                got = client.usedby(rp)
                users = [srv.local_path(prefix, u.get("source")) or u.get("source")
                         for u in got.get("users") or []]
                out["used_by"] = {"users": users[:60], "n": len(users),
                                  "complete": bool(got.get("complete"))}
            except srv.ApiError as e:
                out["used_by"] = {"error": str(e)}
        return out

    def _deps_view(self, d, prefix):
        """Відповідь deps (буває 180 КБ на одну сцену) -> коротке зведення.

        Інтерфейсу не треба кожне запаковане зображення поіменно — йому треба
        «скільки чого» і перелік того, що справді зламано. Плюс перетин із
        тим, що зараз їде з сервера: «сцена тягне файли, які колега щойно
        змінив» — рівно та порада, яку варто дати перед відкриттям.
        """
        state = d.get("state") or "error"
        if state != "ok":
            return {"state": state, "note": d.get("note") or ""}
        links = d.get("links") or []
        counts = {}
        for l in links:
            counts[l.get("state")] = counts.get(l.get("state"), 0) + 1
        problems = []
        for l in links:
            if l.get("state") in srv.PROBLEMS and len(problems) < 40:
                raw = l.get("raw") or ""
                problems.append({
                    "name": l.get("name") or raw.replace("\\", "/").rsplit("/", 1)[-1],
                    "raw": raw, "state": l.get("state"), "kind": l.get("kind"),
                    "target": srv.local_path(prefix, l["target"])
                    if l.get("target") else None})
        closure = d.get("closure") or {}
        files = [x for x in (srv.local_path(prefix, f.get("path"))
                             for f in closure.get("files") or []) if x]
        pid = self.c.get("id")
        incoming = {f["path"] for f in (self._last.get(pid) or {}).get("files", [])
                    if f.get("remote_change")}
        newer = [f for f in files if f in incoming]
        # Які САМЕ файли проєкту сцена тягне — поіменно (сервер це й так
        # віддає; раніше звідси йшло лише число). via — через яку бібліотеку,
        # якщо не напряму: сцена бере риг, а риг — текстури.
        wc, me = self._wc(), d.get("path")
        rows = []
        for f in closure.get("files") or []:
            local = srv.local_path(prefix, f.get("path"))
            if not local:
                continue
            via = f.get("via")
            rows.append({
                "path": local, "kind": f.get("kind") or "",
                "via": None if not via or via == me else (srv.local_path(prefix, via) or via),
                "newer": local in incoming,
                "on_disk": os.path.isfile(os.path.join(wc, local.replace("/", os.sep)))})
        rows.sort(key=lambda r: (r["via"] is not None, r["path"].lower()))
        return {"state": "ok", "blender": d.get("blender"), "total": len(links),
                "counts": counts, "problems": problems, "uses": len(files),
                "files": rows[:300],
                "newer": newer[:20], "newer_n": len(newer),
                "pending": len(closure.get("pending") or [])}

    def used_by_many(self, paths):
        """{файл: [сцени, що на нього посилаються]} — перед здачею видалення.

        Сцени, які видаляються тим самим комітом, не рахуються: попереджати,
        що зламається те, що теж зникає, — шум.
        """
        if not self.server_status().get("ok"):
            return {}
        client, prefix = self._client()
        if client is None:
            return {}
        going = set(paths or [])
        want = [p for p in (paths or []) if str(p).lower().endswith(srv.USABLE)][:40]

        def one(p):
            got = client.usedby(srv.repo_path(prefix, p))
            users = [srv.local_path(prefix, u.get("source")) or u.get("source")
                     for u in got.get("users") or []]
            return [u for u in users if u not in going]

        res = srv.fetch_all(one, want)
        return {p: u for p, u in zip(want, res) if u}

    def conflict_previews(self, path):
        """Обидві сторони конфлікту картинками — щоб вибирати, бачачи.

        Зі свого диска: svn лишає поруч копію того, що приїхало від колеги
        (file.r12), а для тексту ще й file.mine. Сервер питаємо лише тоді,
        коли копії колеги на диску немає — як у конфлікті «твій файл на місці
        командного». Нічого не кидає: без картинок діалог лишається тим самим.
        """
        try:
            full = ex.inside(self._wc(), path)
        except sc.SvnError:
            return {}
        folder, name = os.path.split(full)
        theirs, theirs_rev, mine = None, None, None
        try:
            for n in os.listdir(folder):
                tail = n[len(name):] if n.startswith(name) else ""
                if tail.startswith(".r") and tail[2:].isdigit():
                    if theirs_rev is None or int(tail[2:]) > theirs_rev:
                        theirs_rev, theirs = int(tail[2:]), os.path.join(folder, n)
                elif tail == ".mine":
                    mine = os.path.join(folder, n)
        except OSError:
            pass
        out = {"mine": _thumb(mine or full), "theirs": _thumb(theirs),
               "theirs_rev": theirs_rev}
        if out["theirs"] is None and path.lower().endswith(srv.PREVIEWABLE) \
                and self.server_status().get("ok"):
            client, prefix = self._client()
            if client is not None:
                try:
                    out["theirs"] = self._preview(
                        client, srv.repo_path(prefix, path), theirs_rev)
                except srv.ApiError:
                    pass
        return out

    def _rate(self, kind):
        """Швидкість, ЗАМІРЯНА на попередніх передачах, байтів за секунду.

        Саме заміряна, а не вирахувана: замір показав, що лічильники читань
        дають 1.0-2.0x обсягу залежно від того, один це великий файл чи сотня
        дрібних, тож із них оцінки не зробиш. А ось «скільки байтів за скільки
        секунд насправді поїхало минулого разу» — число чесне, і воно саме
        підлаштовується під мережу конкретної людини.
        """
        try:
            v = float(self.conf.get("rates", {}).get(kind) or 0)
            return v if v > 0 else None
        except (TypeError, ValueError):
            return None

    def _learn_rate(self, kind, nbytes, seconds):
        if not nbytes or nbytes < 4 * 1024 * 1024 or seconds < 1.0:
            return                      # надто дрібно, щоб щось із того вчити
        r = nbytes / seconds
        old = self._rate(kind)
        # ковзне середнє: одна аномально повільна здача не псує оцінку надовго
        self.conf.setdefault("rates", {})[kind] = r if old is None             else old * 0.6 + r * 0.4
        try:
            save_conf(self.conf)
        except Exception:
            pass

    def _tick(self, e):
        self._prog = e

    def _brief(self):
        return [{"id": p["id"], "name": p.get("name") or "project",
                 "wc": p.get("wc"), "url": p.get("url")} for p in self.projects]

    # --- стан ---
    def state(self, remote=False):
        """Ніколи не блокується: якщо йде довга дія — віддає попередній стан."""
        p = self._proj()
        if not p:
            return {"configured": False, "projects": []}
        pid = p["id"]
        base = {"configured": True, "pid": pid, "projects": self._brief(),
                "current": pid, "name": p.get("name") or "project",
                "wc": p.get("wc"), "me": p.get("username"),
                "version": VERSION,
                "trash": desktop.TRASH,       # «Recycle Bin» чи «Trash» — для тексту
                "prefs": self.conf.get("prefs", {})}

        if not self._lock.acquire(blocking=False):
            out = dict(self._last.get(pid) or base)
            out["busy"] = True
            return out
        try:
            if not p.get("wc") or not os.path.isdir(p["wc"]):
                # НЕ майстер: інакше з випадайкою зникає єдиний шлях назад
                return dict(base, broken="The project folder is not available. "
                                         "Maybe a drive is not connected.",
                            files=[], busy=False)
            u, pw = self._creds(p)
            try:
                info = sc.info(p["wc"])
            except sc.SvnError as e:
                if is_broken(e):
                    return dict(base, broken=str(e), files=[], busy=False)
                return dict(self._last.get(pid) or base, warn=str(e))
            meta = {}
            moved = None
            rolled = False
            try:
                files = sc.status(p["wc"], remote=bool(remote), username=u,
                                  password=pw, me=u, meta=meta)
                warn = None
                # лікування перервали — смуга лишається, доки не довершимо
                rolled = sc.rollback_pending(p["wc"])
            except sc.RolledBackError:
                # історію на сервері відкотили: замість сирого E160006 — смуга
                # з поясненням і кнопкою лікування (див. do_repair_rollback)
                files = (self._last.get(pid) or {}).get("files", [])
                warn, rolled = None, True
            except sc.SvnError as e:
                files = (self._last.get(pid) or {}).get("files", [])
                warn = str(e)
                # сервер переїхав: адресу пропонує ВІН, тож лише показуємо її
                # людині, а переводити копію будемо тільки на її дозвіл
                moved = sc.moved_to(e)
            # ЧОМУ НЕ РІЗНИЦЯ РЕВІЗІЙ. Раніше тут стояло HEAD мінус ревізія
            # копії — і одразу після ВЛАСНОЇ здачі людині писало «відстаєш на
            # 1», хоч у неї було все. Причина: svn піднімає ревізію лише зданих
            # шляхів, а не всієї копії, тож її корінь лишається на старому
            # числі. Рахуємо не ревізії, а справжні вхідні зміни — те, що
            # реально приїде під час «Get latest».
            incoming = [{"path": f["path"],
                         "kind": f.get("remote_kind") or "modified"}
                        for f in files if f.get("remote_change")]
            self._last[pid] = dict(base, busy=False, warn=warn, info=info,
                                   files=files, head=meta.get("head"),
                                   incoming=incoming[:300],
                                   incoming_n=len(incoming),
                                   broken=None, moved_to=moved,
                                   rolled_back=rolled,
                                   tidy=self._tidied.get(pid))
            # Старі копії файлів — при старті й не рідше ніж раз на добу
            # (після здачі й оновлення прибирається й так, див. _tidy_soon).
            if time.time() - (p.get("tidied_at") or 0) > self.TIDY_EVERY:
                self._tidy_soon(pid)
            return self._last[pid]
        finally:
            self._lock.release()

    def switch_project(self, pid):
        if self.busy.is_set():
            raise sc.SvnError(
                "Please wait — project “%s” is still talking to the "
                "server." % (self.c.get("name") or "current"))
        if not any(p["id"] == pid for p in self.projects):
            raise sc.SvnError("That project is no longer in the list.")
        self.conf["current"] = pid
        save_conf(self.conf)
        return True

    def forget_project(self, pid):
        """Прибрати зі списку. Файли на диску не чіпаємо."""
        if self.busy.is_set():
            raise sc.SvnError("Please wait — still talking to the server.")
        p = self._proj(pid)
        if not p:
            return True
        held = []
        try:
            u, _ = self._creds(p)
            if p.get("wc") and os.path.isdir(p["wc"]):
                held = [f["path"] for f in sc.status(p["wc"], me=u)
                        if f.get("lock_mine")]
        except sc.SvnError:
            pass
        self.conf["projects"] = [x for x in self.projects if x["id"] != pid]
        if self.conf.get("current") == pid:
            self.conf["current"] = (self.projects[0]["id"]
                                    if self.projects else None)
        self._last.pop(pid, None)
        self._srv.pop(pid, None)
        self._tasks.pop(pid, None)
        self._memo = {k: v for k, v in self._memo.items() if k[0] != pid}
        save_conf(self.conf, dropped={pid})
        if held:
            return ("Project removed from the list. WARNING: %d file(s) are "
                    "still locked by you — nobody else can edit them until you "
                    "connect to this project again and release them."
                    % len(held))
        return "Project removed from the list. The files on disk are untouched."

    def set_password(self, password, pid=None):
        """Переввести пароль, не запускаючи повторне підключення."""
        p = self._proj(pid)
        if not p:
            raise sc.SvnError("There is no project")
        return self._store_password(p, password)

    def _store_password(self, p, password):
        key = "proj:" + p["id"]
        # Відповідь сервера пам'ятається хвилинами (див. server_status) — зі
        # старим паролем вона була б «не пускає» ще довго після виправлення.
        self._srv.pop(p["id"], None)
        self._tasks.pop(p["id"], None)
        self._memo = {k: v for k, v in self._memo.items() if k[0] != p["id"]}
        try:
            keyring.set_password(KEYRING_SERVICE, key, password or "")
            if keyring.get_password(KEYRING_SERVICE, key) != (password or ""):
                raise RuntimeError("not stored")
            return True
        except Exception:
            # мовчати не можна: людина днями не знатиме, що пароль не лягає
            raise sc.SvnError(
                "The password could not be saved in Windows. APSVN will still "
                "work, but you will have to type the password again after a "
                "restart.")

    # --- підключення ---
    def probe(self, folder, url):
        """Що вже лежить у теці — ДО того, як щось качати."""
        st = sc.probe_dir(folder or "")
        if st["state"] == "subdir":
            raise sc.SvnError(
                "This folder is inside another project (%s). Pick a folder "
                "outside it — nested projects break the file list."
                % st.get("wcroot"))
        if st["state"] == "wc":
            have = (st.get("url") or "").rstrip("/")
            if have and have != (url or "").rstrip("/"):
                raise sc.SvnError(
                    "This folder already holds a different project:\n%s\n"
                    "Pick an empty folder, or point at that project instead."
                    % have)
        return st

    def add_project(self, url, folder, username, password, name=None):
        url, folder = (url or "").strip().rstrip("/"), (folder or "").strip()
        username = (username or "").strip()
        if not url or not folder or not username:
            raise sc.SvnError("Fill in the address, the folder and the user name")
        os.makedirs(folder, exist_ok=True)
        st = self.probe(folder, url)          # перевірка ДО збереження

        pid = project_id(url, folder)
        rec = {"id": pid, "name": (name or "").strip() or
               url.rstrip("/").split("/")[-1],
               "wc": folder, "url": url, "username": username}
        self.conf["projects"] = [x for x in self.projects if x["id"] != pid]
        self.conf["projects"].append(rec)
        self.conf["current"] = pid
        # запамʼятовуємо ДО завантаження: обірваний перший чекаут потім
        # продовжиться, а не почнеться з нуля
        save_conf(self.conf)
        self._store_password(rec, password)

        def work():
            if st["state"] in ("wc", "broken"):
                try:
                    sc.cleanup(folder)
                except sc.SvnError:
                    pass
                sc.update(folder, username=username, password=password,
                          progress=self._tick)
            else:
                sc.checkout(url, folder, username=username, password=password,
                            progress=self._tick)
            # разово захищаємо вже наявні бінарники (нові захистить auto-props)
            try:
                need = sc.scan_unprotected(folder)
                if need:
                    sc.set_needs_lock(folder, need)
                    sc.commit(folder, need,
                              "APSVN: protect files from simultaneous editing",
                              username=username, password=password)
            except sc.SvnError:
                pass
            return True

        return self._guard(work)

    # стара назва — щоб не ламати наявні виклики й тести
    setup = add_project

    # --- сервер студії: увійти раз і взяти проєкти ---
    def _studio_login(self, address=None):
        """(Where, користувач, пароль) — вхід, збережений з проєкту на цьому ж
        сервері студії (поточний — першим). None — такого ще немає."""
        want = srv.studio_at(address) if address else None
        cur = self._proj()
        for p in ([cur] if cur else []) + [x for x in self.projects if x is not cur]:
            w = srv.studio_at(p.get("url"))
            if not w or (want and w.api != want.api):
                continue
            u, pw = self._creds(p)
            if u and pw:
                return w, u, pw
        return None

    def studio_known(self):
        """Для «＋»: чи вже є вхід на сервер студії — тоді пароль не питаємо."""
        got = self._studio_login()
        return {"address": got[0].site, "user": got[1]} if got else None

    def _studio_creds(self, address, username, password):
        if password:
            w = srv.studio_at(address)
            if not w:
                raise sc.SvnError("That does not look like a server address.")
            u = (username or "").strip()
            if not u:
                raise sc.SvnError("Type your user name.")
            return w, u, password
        got = self._studio_login(address)
        if not got:
            raise sc.SvnError("Sign in to the studio server first.")
        return got

    def _default_base(self):
        """Куди класти проєкти, якщо людина ще не вибрала: туди ж, де лежать
        уже підключені, інакше — «Projects» у домашній теці."""
        up = [os.path.dirname(os.path.abspath(p["wc"])) for p in self.projects
              if p.get("wc")]
        return (max(set(up), key=up.count) if up
                else os.path.join(os.path.expanduser("~"), "Projects"))

    def studio_projects(self, address=None, username=None, password=None):
        """Проєкти, які ця людина може взяти з сервера студії (/api/v1/repos).

        Пароль дали — перевіряємо ним і НІЧОГО не зберігаємо, поки людина не
        візьме хоч один проєкт. Не дали — вхід із уже підключеного проєкту на
        тому ж сервері: «увійти раз».
        """
        w, u, pw = self._studio_creds(address, username, password)
        try:
            got = srv.Client(w, u, pw).get("repos")
        except srv.ApiError as e:
            if e.code == 401:                    # srv.AUTH — про задачі й прев'ю
                raise sc.SvnError("That user name or password is not right.")
            if e.code == 404:
                raise sc.SvnError("That server does not list its projects — it is "
                                  "not the studio server. Connect by the project's "
                                  "address instead.")
            raise sc.SvnError(str(e))
        rows = []
        for r in got.get("repos") or []:
            name = str(r.get("name") or "")
            if not folder_name(name):
                continue
            url = w.svn + urllib.parse.quote(name, safe="")
            here = [p["wc"] for p in self.projects
                    if (p.get("url") or "").rstrip("/") == url or
                    (p.get("url") or "").startswith(url + "/")]
            rows.append({"name": name, "url": url, "have": here,
                         "archived": bool(r.get("archived")),
                         "author": r.get("author"), "date": r.get("date")})
        rows.sort(key=lambda x: x["name"].lower())
        return {"address": w.site, "user": u, "projects": rows,
                "base": self._default_base()}

    def add_studio_project(self, name, base, address=None, username=None,
                           password=None):
        """Узяти проєкт із сервера студії — у підтеку base/<ім'я проєкту>.

        Людина вибирає лише, КУДИ класти проєкти; теку проєкту робимо самі.
        Чужого не чіпаємо: тека з таким ім'ям уже є і в ній щось своє —
        відмова для цього проєкту (решта беруться). Копія цього ж проєкту на
        тому місці — просто підключаємо її, нічого не качаючи заново.
        """
        w, u, pw = self._studio_creds(address, username, password)
        sub = folder_name(name)
        if not sub:
            raise sc.SvnError("That project name cannot be a folder name.")
        base = (base or "").strip()
        if not base:
            raise sc.SvnError("Choose where to put the projects.")
        base = os.path.abspath(base)
        here = sc.probe_dir(base)
        if here["state"] in ("wc", "subdir", "broken"):
            raise sc.SvnError("“%s” is inside another project. Pick a folder "
                              "outside it — a project inside a project breaks "
                              "the file list." % base)
        folder = os.path.join(base, sub)
        if os.path.isdir(folder) and os.listdir(folder) and \
                not os.path.isdir(os.path.join(folder, ".svn")):
            raise sc.SvnError("“%s” already exists and has other files in it — "
                              "APSVN does not mix a project into them. Pick "
                              "another place, or empty that folder." % folder)
        url = w.svn + urllib.parse.quote(str(name), safe="")
        self.add_project(url, folder, u, pw, name=str(name))
        return {"name": str(name), "folder": folder}

    # --- дії ---
    def do_update(self):
        u, p = self._creds()
        last = self._last.get(self.c.get("id")) or {}
        total = last.get("incoming_n") or None
        try:
            out = self._guard(sc.update, self._wc(), username=u, password=p,
                              progress=self._tick, total=total)
        finally:
            self._after_update()
        self._tidy_soon()
        return out

    def _after_update(self):
        """Після «Get latest» застаріле все, що рахувалося від старої копії.

        Задачі (колега міг здати й відправити на перевірку), шоти, версії
        файлів, картинки «найновішої версії» — їх пам'ятали хвилинами, і
        людина, що щойно натиснула «Get latest», бачила б учорашнє. Навіть
        коли оновлення впало посередині: частина файлів уже нова.
        """
        self._tasks_stale()
        self._versions.clear()
        self._head += 1

    def do_commit(self, paths, message, keep_locks=None, review=None):
        """Здати вибране. review — id задач, які після здачі піти на перевірку.

        Статус «в роботу» тут не ставиться НАВМИСНО: перший коміт виконавця
        сервер переводить у роботу сам, за кілька секунд. Зробити це ще й тут —
        значить подвоїти подію в стрічці задачі.
        """
        wc, (u, p) = self._wc(), self._creds()
        message = (message or "").strip()
        if not message:
            raise sc.SvnError("Write a short note about what you did")

        def work():
            st = {f["path"]: f for f in sc.status(wc, me=u)}
            # Перенос здається лише обома половинами разом — інакше svn
            # відмовляє (E200009 «both sides of the move must be committed
            # together», перевірено tests/exp_move.py). Людина в списку бачить
            # одну — нове місце, — тож другу додаємо самі.
            sel = list(paths)
            for x in list(sel):
                f = st.get(x) or {}
                for other in (f.get("moved_from"), f.get("moved_to")):
                    if other and other not in sel:
                        sel.append(other)
            # Збираємо ВСІ перепони одразу, а не падаємо на першій. З появою
            # «виділити все» людина позначає сорок файлів, і відмова по одному
            # перетворилася б на сорок заходів.
            junk, taken, unlocked = [], [], []
            for x in sel:
                if sc.JUNK_RE.search(os.path.basename(x)):
                    junk.append(x)
                    continue
                f = st.get(x, {})
                # бінарник без свого лока: краще відмовити зараз, ніж лити
                # гігабайти й отримати відмову сервера наприкінці
                if f.get("status") == "modified" and f.get("binary") \
                        and not f.get("lock_mine"):
                    who = f.get("lock_owner")
                    if who and not f.get("lock_stale"):
                        taken.append("%s — %s" % (x, who))
                    else:
                        unlocked.append(x)
            if junk or taken or unlocked:
                parts = []
                if junk:
                    parts.append("Blender's temporary copies are never "
                                 "submitted:\n" + _bullets(junk))
                if taken:
                    parts.append("Locked by someone else — ask them to submit "
                                 "and release:\n" + _bullets(taken))
                if unlocked:
                    parts.append("Lock these before submitting, otherwise you "
                                 "would overwrite a colleague's work:\n"
                                 + _bullets(unlocked))
                raise sc.SvnError("\n\n".join(parts))
            def under_new_dir(x):
                """Файл усередині кинутої теки. `svn status` туди не заходить,
                тож у st такого шляху немає — але додати його все одно треба."""
                parts = x.replace("\\", "/").split("/")[:-1]
                return any(st.get("/".join(parts[:i]), {}).get("status")
                           == "unversioned" for i in range(1, len(parts) + 1))

            fresh = [x for x in sel
                     if st.get(x, {}).get("status") == "unversioned"
                     or (x not in st and under_new_dir(x))]
            gone = [x for x in sel if st.get(x, {}).get("status") == "missing"]
            send = list(sel)
            if fresh:
                # Якщо вибрано теку, svn add додасть її вміст сам. Передавати
                # ще й окремі файли з неї не можна — другий add на той самий
                # файл падає з «уже під версійним контролем».
                fresh = [x for x in fresh
                         if not any(x != d and x.startswith(d + "/")
                                    for d in fresh)]
                sc.add(wc, fresh)
                after = {f["path"]: f for f in sc.status(wc, me=u)}
            else:
                after = st
            # Нові теки-батьки мусять їхати разом зі своїм вмістом, інакше svn
            # відмовиться: «тека не існує в репозиторії, а її дитина в коміті
            # є». Буває двояко: svn add --parents завів теки для кинутої теки з
            # кадрами — або файл перенесли в теку, яку svn ще не знав, і
            # move_items її додав. Тому перевіряємо все, що їде, а не лише нове.
            have = set(send)
            for x in list(send):
                parts = x.replace("\\", "/").split("/")[:-1]
                for i in range(1, len(parts) + 1):
                    d = "/".join(parts[:i])
                    if d not in have and after.get(d, {}).get("status") == "added":
                        send.insert(0, d)          # теки — перед своїм вмістом
                        have.add(d)
            if gone:
                sc.remove(wc, gone)
            # Скільки рядків svn насправді надрукує. Вибраних рядків для цього
            # брати НЕ можна: позначивши одну теку, людина здає тисячі файлів,
            # і поступ показував би «файл 2062 з 1». svn звітує і про теки, тож
            # рахуємо всі записи під вибраним, а не самі лише файли.
            picked = set(send)
            expect, nbytes, edited = 0, 0, False
            for q, f in after.items():
                if f.get("status") not in ("added", "modified", "deleted",
                                           "replaced"):
                    continue
                if not (q in picked or any(q.startswith(d + "/") for d in picked)):
                    continue
                expect += 1
                # Обсяг передачі — файли, чий вміст svn справді пройде.
                # Видалений сюди не йде, хоч і лежить на диску до кінця здачі
                # (див. sc.remove): раніше він роздував обсяг, і смуга
                # кінчалась, не дійшовши й до половини.
                if f.get("status") == "deleted":
                    continue
                full = os.path.join(wc, q.replace("/", os.sep))
                try:
                    nbytes += os.path.getsize(full)
                except OSError:
                    pass
                # змінений файл svn шле лише різницею — вікно мусить це
                # пояснити, інакше мала швидкість мережі виглядає збоєм
                if f.get("status") in ("modified", "replaced") \
                        and os.path.isfile(full):
                    edited = True
            t0 = time.monotonic()
            # Лок після здачі СПАДАЄ — так просив користувач і так поводиться
            # svn за замовчуванням. Зворотний бік реальний: файл із
            # svn:needs-lock тієї ж миті стає read-only, і якщо він відкритий
            # у Blender, наступний Ctrl+S відмовить. Тому про це кажемо в
            # тості, а перемикач лишається під рукою в рядку здачі.
            keep = self.conf.get("prefs", {}).get("keep_locks", False) \
                if keep_locks is None else bool(keep_locks)
            holders = _placeholders(wc, send, after)
            url = self.c.get("url") or ""
            gauge = self._meter_for(url)
            last = {}

            def tick(e):
                e["edited"] = edited
                last.clear()
                last.update(e)
                self._tick(e)

            # Смуга — за тим, скільки svn уже пройшов по файлах (див.
            # sc._io_counts). Крім file://: там svn пише ще й у сховище.
            commit = lambda g: sc.commit(
                wc, send, message, username=u, password=p,
                progress=tick, total=expect or len(send),
                total_bytes=nbytes or None, rate_hint=self._rate("upload"),
                keep_locks=keep, meter=g,
                track_writes=not url.startswith("file:"))
            try:
                try:
                    out = commit(gauge)
                except sc.SvnError:
                    # Через лічильник svn до сервера так і не дійшов — значить,
                    # завадив саме він (жодної транзакції ще не почато), тож
                    # здаємо ще раз напряму, як було до лічильника. Дійшов —
                    # помилка справжня (хук, «застаріло», мережа), її й кажемо.
                    # Спершу зупинити тунель: свої цифри він звітує раз на
                    # 0.2 с, і швидка відмова інакше читалася б як «не дійшов».
                    if gauge is None:
                        raise
                    gauge.stop()
                    if gauge.conns:
                        raise
                    activity("submit: the upload meter did not reach the "
                             "server — sent directly")
                    gauge = None
                    out = commit(None)
            finally:
                if gauge is not None:
                    gauge.stop()
                _drop_placeholders(holders)
            took = time.monotonic() - t0
            # Швидкість на майбутнє — у байтах ФАЙЛІВ за секунду: саме так її
            # і вживає оцінка залишку там, де поступу не виміряти.
            self._learn_rate("upload", nbytes, took)
            done = sc.COMMIT_RE.search(out)
            up = gauge.up if gauge is not None else 0
            # Підсумок — окремим рядком у самому кінці, після важливішого
            # (лок, перевірка). Мережею змінений файл їде лише різницею, тож
            # надіслано буває набагато менше за розмір — і це добре.
            stats = ""
            if nbytes > 8 * 1024 * 1024 and done:
                stats = "\n%s in %s" % (human_size(nbytes), _mmss(took))
                if up and up < nbytes * 0.9:
                    stats += ("; only the changes were sent (%s)." if edited
                              else "; %s sent, compressed.") % human_size(up)
                else:
                    stats += ", %.1f MB/s." % (nbytes / 1048576 / max(took, 0.001))
            if nbytes >= 64 * 1024 * 1024 and done:
                # Для журналу: скільки svn пройшов по файлах (на цьому стоїть
                # смуга) і скільки пішло мережею — щоб справжні здачі могли
                # підтвердити або спростувати дослід із _io_counts.
                walked = last.get("bytes") if last.get("basis") == "files" else None
                activity("submit r%s: %s in %s; svn went through %s; "
                         "uploaded %s" % (
                             done.group(1), human_size(nbytes), _mmss(took),
                             "%s (%.2fx)" % (human_size(walked), walked / nbytes)
                             if walked else "—",
                             human_size(up) if up else "—"))
            if gone and sc.COMMIT_RE.search(out):
                # видалене лишалося на диску, щоб пережити коміт (див. remove)
                sc.purge_deleted(wc, gone)
            # локи навмисно переживають коміт (див. svn_client.commit) —
            # людина має про це знати, інакше файл лишиться зайнятим мовчки
            held = [x for x in paths if st.get(x, {}).get("lock_mine")
                    and not st.get(x, {}).get("moved_to")]
            if held and sc.COMMIT_RE.search(out):
                if keep:
                    out += (" The file stays locked by you — release it when "
                            "you are done." if len(held) == 1 else
                            " %d files stay locked by you — release them when "
                            "you are done." % len(held))
                else:
                    out += (" The file is no longer locked and is read-only "
                            "again — lock it before you keep editing."
                            if len(held) == 1 else
                            " %d files are no longer locked and are read-only "
                            "again — lock them before you keep editing."
                            % len(held))
            done = sc.COMMIT_RE.search(out)
            if review and done:
                out += self._send_to_review(review, message, done.group(1))
            return out + stats

        out = self._guard(work)
        if sc.COMMIT_RE.search(out or ""):
            self._tidy_soon()
        return out

    @staticmethod
    def _meter_for(url):
        """Лічильник байтів на трубі до сервера — лише для https (там svn іде
        CONNECT-тунелем, і вмісту ніхто, крім сервера, не бачить). Не вийшло
        відкрити — None: здача піде напряму, як раніше, без відсотків."""
        try:
            u = urllib.parse.urlsplit(url or "")
            if u.scheme != "https" or not u.hostname:
                return None
            return meter.Meter(u.hostname, u.port or 443)
        except (OSError, ValueError):
            return None

    # --- прибирання старих копій файлів (.svn/pristine) ---
    TIDY_DELAY = 3               # с: спершу хай інтерфейс оновиться після дії
    TIDY_EVERY = 20 * 3600       # с: і не рідше ніж раз на добу (при старті теж)

    def _tidy_soon(self, pid=None, wait=False):
        """Прибрати старі копії файлів проєкту — у фоні, коли APSVN вільний.

        Після здачі й оновлення (саме тоді старі оригінали й з'являються), при
        старті та раз на добу. Одне прибирання на проєкт за раз.
        """
        p = self._proj(pid)
        if not p or p["id"] in self._tidying:
            return
        self._tidying.add(p["id"])

        def run():
            try:
                if self.TIDY_DELAY:
                    time.sleep(self.TIDY_DELAY)
                self._tidy(p)
            except Exception:
                pass                      # фонове прибирання ніколи не валить програму
            finally:
                self._tidying.discard(p["id"])

        if wait:
            run()
        else:
            threading.Thread(target=run, daemon=True, name="apsvn-tidy").start()

    def _tidy(self, p):
        """Одне прибирання під замком дій — як будь-яке коротке читання.

        Іде передача (busy) — не чекаємо й не пхаємося: наступного разу.
        Коротке читання (фонова звірка) — чекаємо, воно секундне. Замок
        тримаємо, щоб ніяка наша ж дія не почалась посеред прибирання.
        """
        wc = p.get("wc")
        if not wc or not os.path.isdir(wc):
            return None
        try:
            self._take("busy", 30)
        except sc.SvnError:
            return None
        try:
            got = sc.vacuum(wc)
        finally:
            self._lock.release()
        p["tidied_at"] = time.time()
        save_conf(self.conf)
        if not got or got[0] is None:
            activity("tidy %s: skipped — the copy was busy" % (p.get("name") or wc))
            return None
        before, after = got[0], got[1] or 0
        freed = max(0, before - after)
        self._tidied[p["id"]] = {"at": time.time(), "freed": freed,
                                 "before": before, "after": after}
        activity("tidy %s: .svn/pristine %s -> %s, freed %s" % (
            p.get("name") or wc, human_size(before), human_size(after),
            human_size(freed)))
        return got

    def _send_to_review(self, ids, message, rev):
        """Після здачі — задачі на перевірку. Ніколи не валить саму здачу.

        Коміт уже на сервері; якщо статус не змінився (сервер недоступний,
        правило не пустило), людина має про це дізнатися, але повідомлення
        «здача не вдалася» було б неправдою.

        Порядок з автостартом сервера байдужий: він переводить у роботу лише
        з To do і Retake, тож задачу, яку ми вже віддали на перевірку, не
        чіпає; а якщо встиг першим — з роботи на перевірку виконавцю можна.
        """
        client, _ = self._client()
        if client is None:
            return (" The task could not be sent to review — the server "
                    "is not answering. Do it from the “My tasks” tab.")
        moved, failed = [], []
        for tid in ids or []:
            try:
                got = client.set_status(int(tid), "wfa",
                                        "%s\n(commit %s)" % (message, rev))
                moved.append((got.get("task") or {}).get("name") or "#%s" % tid)
            except (srv.ApiError, ValueError, TypeError) as e:
                failed.append(str(e))
        self._tasks_stale()                        # показати новий статус одразу
        msg = ""
        if moved:
            msg += " Sent to review: %s." % ", ".join("“%s”" % n for n in moved)
        if failed:
            msg += (" The task was not sent to review: %s"
                    % "; ".join(sorted(set(failed))))
        return msg

    def relocate(self, new_url):
        """Перевести проєкт на нову адресу сервера — лише за згодою людини."""
        p = self._proj()
        if not p:
            raise sc.SvnError("There is no project")
        new_url = (new_url or "").strip().rstrip("/")
        if not new_url.startswith(("http://", "https://", "svn://", "file:///")):
            raise sc.SvnError("That does not look like a project address.")
        u, pw = self._creds(p)
        out = self._guard(sc.relocate, p["wc"], new_url, username=u, password=pw)
        p["url"] = new_url
        save_conf(self.conf)
        self._last.pop(p["id"], None)
        self._srv.pop(p["id"], None)          # новий сервер — нове API
        self._tasks.pop(p["id"], None)
        self._memo = {k: v for k, v in self._memo.items() if k[0] != p["id"]}
        return out

    # --- провідник проєкту ---
    def browse(self, path=""):
        """Вміст однієї теки — БЕЗ мережі (див. шапку explorer.py).

        Що нового на сервері й чиї локи — з останньої синхронізації, яку
        state() і так робить кожні 10 с. Раніше кожен клік по теці йшов на
        сервер і під час передачі взагалі відмовляв; тепер ходити проєктом
        можна й посеред передачі — лише без свіжого локального svn, бо той
        поруч зі svn, що пише, впирається в замок копії.
        """
        wc = self._wc()
        known = (self._last.get(self.c.get("id")) or {}).get("files")
        return ex.browse(wc, path, known=known if known is not None else [],
                         local=not self.busy.is_set())

    INDEX_TTL = 15          # с: скільки пам'ятати обхід диска для пошуку
    LOG_TTL = 120           # с: скільки пам'ятати журнал зі шляхами

    def search_files(self, query):
        """Пошук по всьому проєкту — для провідника (див. finder). Без мережі.

        Обхід диска пам'ятаємо INDEX_TTL секунд: інакше кожна літера в полі
        пошуку обходила б увесь проєкт заново. Довга дія пам'ять скидає
        (_guard). Що з файлом у svn — з останньої синхронізації, як у browse().
        """
        wc = self._wc()
        if not finder.words(query):
            return {"entries": [], "total": 0, "partial": False}
        pid = self.c.get("id")
        got = self._index.get(pid)
        if not got or got["wc"] != wc or time.time() - got["at"] > self.INDEX_TTL:
            idx, cut = finder.index(wc)
            got = self._index[pid] = {"at": time.time(), "wc": wc, "idx": idx,
                                      "cut": cut}
        known = (self._last.get(pid) or {}).get("files") or []
        out = finder.files(query, got["idx"], known)
        out["partial"] = got["cut"]
        return out

    def search_log(self, query):
        """Коміти зі словами пошуку — в описі, в авторі чи в шляхах файлів.

        Журнал зі шляхами (останні sc.LOG_SEARCH_DEPTH комітів) тягнемо з
        сервера ОДИН раз і пам'ятаємо LOG_TTL секунд — або до першої довгої
        дії (_guard), яка могла щось здати чи оновити.
        """
        if not finder.words(query):
            return {"rows": [], "total": 0, "searched": 0, "more": False}
        pid = self.c.get("id")
        memo = self._logv.get(pid)
        if not memo or time.time() - memo["at"] > self.LOG_TTL:
            u, p = self._creds()
            entries = sc.log_paths(self._wc(), username=u, password=p)
            memo = self._logv[pid] = {"at": time.time(), "entries": entries}
        out = finder.commits(query, memo["entries"])
        out["searched"] = len(memo["entries"])
        out["more"] = len(memo["entries"]) >= sc.LOG_SEARCH_DEPTH
        return out

    def full_paths(self, paths):
        """Повні шляхи на диску — у тому вигляді, який розуміє ця система."""
        wc = self._wc()
        return [ex.inside(wc, p) for p in (paths or [])]

    def copy_paths(self, paths):
        """Скопіювати шляхи файлів — по одному в рядку, щоб вставляти в Blender."""
        full = self.full_paths(paths)
        if not full:
            raise sc.SvnError("Nothing was picked")
        sep = "\r\n" if desktop.WINDOWS else "\n"
        if not desktop.copy_text(sep.join(full)):
            raise sc.SvnError("Could not put the path on the clipboard")
        return ("Copied: " + full[0]) if len(full) == 1 \
            else "Copied %d paths" % len(full)

    def drag_supported(self):
        return desktop.drag_supported(window)

    def drag_out(self, paths):
        """Потягнути файли з вікна: у Blender, у Провідник, на свою теку.

        НЕ бере довгий замок і нічого не міняє: це лише «ось тобі файли».
        Перенос, якщо кинули на теку в самому APSVN, інтерфейс зробить потім
        окремим move_items — коли вже відомо, куди саме.
        """
        wc = self._wc()
        full = [ex.inside(wc, p) for p in (paths or [])]
        full = [f for f in full if os.path.exists(f)]
        if not full:
            return "none"
        r = desktop.drag_files(window, full)
        return "unsupported" if r is None else r

    def move_items(self, paths, dest):
        """Перенести файли й теки в іншу теку проєкту.

        Через svn move, а не простим перенесенням на диску: так історія йде
        за файлом, а сервер переносить за ним і задачу. Здавати треба обидві
        половини разом — це робить do_commit сам, людина бачить один рядок.

        Кожен файл — окремо: один, що не може поїхати (чужий лок, тезка в
        теці призначення), не зупиняє решту, а потрапляє в перелік із
        причиною — як і в restore_many.
        """
        wc, (u, p) = self._wc(), self._creds()
        dest = (dest or "").replace("\\", "/").strip("/")
        paths = [x.replace("\\", "/").strip("/") for x in (paths or [])
                 if x and x.strip("/")]
        if not paths:
            raise sc.SvnError("Nothing was picked")
        known = {f["path"]: f for f in
                 (self._last.get(self.c.get("id")) or {}).get("files") or []}

        def work():
            dfull = ex.inside(wc, dest)
            if not os.path.isdir(dfull):
                raise sc.SvnError("That folder is no longer there.")
            st = {f["path"]: f for f in sc.status(wc, me=u)}

            def loose(x):
                """Невідоме svn: саме або всередині невідомої теки."""
                return any(q == x or x.startswith(q + "/") for q, f in st.items()
                           if f.get("status") == "unversioned")

            def other_lock(x):
                """Хто інший тримає x (або щось усередині теки x)."""
                for q, f in known.items():
                    if (q == x or q.startswith(x + "/")) and f.get("lock_owner") \
                            and not f.get("lock_mine") and not f.get("lock_stale"):
                        return f["lock_owner"]
                return None

            moved, skipped, carried_lock = [], [], False
            dest_ready = not loose(dest)
            for rel in paths:
                name = rel.rsplit("/", 1)[-1]
                parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
                target = (dest + "/" + name) if dest else name
                if parent == dest:
                    continue                         # і так тут
                src = ex.inside(wc, rel)
                if not os.path.exists(src):
                    skipped.append("%s — it is no longer there" % rel)
                    continue
                if dest == rel or dest.startswith(rel + "/"):
                    skipped.append("%s — a folder cannot go inside itself" % rel)
                    continue
                if os.path.exists(ex.inside(wc, target)):
                    skipped.append("%s — “%s” already has a file with that name"
                                   % (rel, dest or "the project root"))
                    continue
                f = st.get(rel) or {}
                if f.get("status") in ("conflicted", "missing", "deleted"):
                    skipped.append("%s — sort out its state in “Changes” first"
                                   % rel)
                    continue
                who = other_lock(rel)
                if who:
                    # Здача переносу видаляє старе місце, а видалити файл під
                    # чужим локом сервер не дасть — краще сказати зараз, ніж
                    # наприкінці здачі. І колега просто зараз у ньому працює.
                    skipped.append("%s — %s is working on it; ask them to submit "
                                   "and release first" % (rel, who))
                    continue
                try:
                    if loose(rel):
                        # svn про нього не знає — звичайне перенесення файлу
                        shutil.move(src, os.path.join(dfull, name))
                    else:
                        if not dest_ready:
                            sc.add_dir(wc, dest)
                            dest_ready = True
                        sc.move_into(wc, rel, dest)
                        if f.get("lock_mine"):
                            carried_lock = True
                    moved.append(name)
                except (sc.SvnError, OSError) as e:
                    skipped.append("%s — %s" % (rel, e))

            if not moved and skipped:
                raise sc.SvnError("Nothing was moved:\n" + _bullets(skipped))
            if not moved:
                return "Already there"
            where = "“%s”" % (dest.rsplit("/", 1)[-1] if dest else "the project root")
            msg = ("Moved “%s” to %s." % (moved[0], where) if len(moved) == 1
                   else "Moved %d items to %s." % (len(moved), where))
            msg += " Not on the server yet — submit it in “Changes”."
            if carried_lock:
                # Лок тримається за старе місце (перевірено tests/exp_move.py):
                # після здачі файл на новому місці вільний і знову read-only.
                msg += (" Your lock stays with the old place until you submit; "
                        "after that, lock it again if you keep editing.")
            if skipped:
                msg += "\n\nLeft where they were:\n" + _bullets(skipped)
            return msg

        return self._guard(work)

    def move_back(self, path):
        """Повернути перенесене туди, звідки взяли.

        svn сам упізнає повернення: статус стає чистим, наче нічого й не було,
        а зміни, зроблені у файлі вже після переносу, лишаються (перевірено
        tests/exp_move.py). Тому це не «скасувати все», а саме «на місце».
        """
        wc, (u, p) = self._wc(), self._creds()

        def work():
            f = {x["path"]: x for x in sc.status(wc, me=u)}.get(path) or {}
            src = f.get("moved_from")
            if not src:
                raise sc.SvnError("This was not moved — there is nowhere to put it back.")
            home = src.rsplit("/", 1)[0] if "/" in src else ""
            if not os.path.isdir(ex.inside(wc, home)):
                raise sc.SvnError("The folder it came from is gone: %s"
                                  % (home or "(project root)"))
            if os.path.exists(ex.inside(wc, src)):
                raise sc.SvnError("There is already something at %s" % src)
            sc.move_into(wc, path, home)
            return "“%s” is back in “%s”." % (src.rsplit("/", 1)[-1],
                                              home or "the project root")

        return self._guard(work)

    def file_details(self, path):
        if self.busy.is_set():
            raise sc.SvnError("Please wait — a transfer is in progress.")
        return ex.details(self._wc(), path)

    def open_file(self, path, take_lock=False):
        """Відкрити файл у програмі за замовчуванням.

        take_lock=True — спершу зайняти. Це головний шлях: без лока бінарник
        лежить read-only, людина попрацює в ньому годину і не зможе зберегти.
        Список дозволених розширень — бо запуск файлу з мережевої шари це
        запуск чужого коду.
        """
        wc, (u, p) = self._wc(), self._creds()
        full = ex.inside(wc, path)
        if not os.path.isfile(full):
            raise sc.SvnError("That file is no longer there.")
        if not path.lower().endswith(ex.OPENABLE):
            raise sc.SvnError(
                "APSVN does not open files of this kind — use “Show in "
                "folder” and open it yourself if you trust it.")
        # Blender — ДО лока: нічим відкрити — то й займати нема чого.
        exe = self._blender_for_open() if path.lower().endswith(".blend") else None
        if take_lock:
            self._lock_explained(wc, [path], u, p)
        if exe:
            try:
                blender.launch(exe, full)
            except OSError:
                raise sc.SvnError("Could not start Blender: %s" % exe)
        elif not desktop.open_path(full):
            raise sc.SvnError("Could not open the file")
        return ("Locked and opened" if take_lock else "Opened")

    # --- тема студії: APSVN у кольорах студії, як її сайт ---
    def _keep_look(self, p, look, client):
        """Пам'ятати тему в проєкті — без мережі вона та сама — а лого файлом.

        Лого качаємо лише тоді, коли змінилася його адреса: ?v= у ній міняється
        разом із картинкою, тож за адресою його можна тримати скільки завгодно.
        """
        f = None
        if look["logo_url"]:
            key = hashlib.sha1((client.where.origin + look["logo_url"])
                               .encode("utf-8")).hexdigest()[:16]
            f = os.path.join(CONF_DIR, "logos", key + ".txt")
            if not os.path.isfile(f):
                try:
                    got = client.blob(look["logo_url"])
                    uri = srv.data_uri(*got) if got else None
                    if uri:
                        os.makedirs(os.path.dirname(f), exist_ok=True)
                        with open(f, "w", encoding="ascii") as fh:
                            fh.write(uri)
                except (srv.ApiError, OSError):
                    pass
            if not os.path.isfile(f):
                f = None
        keep = {"name": look["name"], "colors": look["colors"], "logo_file": f}
        if p.get("studio_look") != keep:
            p["studio_look"] = keep
            save_conf(self.conf)

    def studio_look(self, fresh=True):
        """Тема студії для інтерфейсу; None — сервер її не має (не svn-native).

        fresh=False — лише те, що запам'ятав проєкт, без жодного запиту: так
        програма з першої ж миті в кольорах студії, а не блимає своїми, поки
        сервер відповідає.

        themed — чи задав адміністратор хоч щось (колір або лого). Ні — APSVN
        лишається у своєму вигляді, хоч назва студії й є (вона типово є
        завжди): «↺ у панелі» має повертати APSVN до себе.
        """
        if fresh:
            self.server_status()              # освіжає studio_look у проєкті
        look = (self._proj() or {}).get("studio_look")
        if not look:
            return None
        logo = None
        f = look.get("logo_file")
        if f and os.path.isfile(f):
            try:
                with open(f, encoding="ascii") as fh:
                    text = fh.read()
                logo = text if text.startswith("data:image/") else None
            except (OSError, ValueError):
                logo = None
        colors = {k: (look.get("colors") or {}).get(k) for k in THEME_KEYS}
        return {"name": look.get("name"), "colors": colors, "logo": logo,
                "themed": bool(logo or any(colors.values()))}

    def window_colors(self, bg=None, fg=None):
        """Заголовок вікна — як шапка студії (Windows 11); None — системний."""
        ok = lambda c: c if isinstance(c, str) and _HEX.match(c) else None
        return desktop.caption_colors(window, ok(bg), ok(fg))

    # --- який Blender відкриває .blend (див. blender.py) ---
    def _blender_rule(self):
        """Яка версія діє для цього проєкту: із сервера, без мережі — остання
        відома. version — та, що діє; pinned — своя в проєкту (а не студійна);
        studio — студійна (лише показати)."""
        s = self.server_status()
        if s.get("ok"):
            return {"version": s.get("blender"), "pinned": bool(s.get("blender_pinned")),
                    "studio": s.get("blender_studio")}
        p = self._proj() or {}
        return {"version": p.get("studio_blender"), "pinned": bool(p.get("blender_pinned")),
                "studio": None}

    @staticmethod
    def _who(rule):
        return "This project" if rule["pinned"] else "The studio"

    def _blender_for_open(self):
        """Чим відкривати .blend: шлях до Blender'а; None — як вирішить система.

        Студія задала версію — лише вона. Немає її тут — відмова (і ДО лока):
        в іншій версії сцена може щось загубити, тож «відкрити хоч чимось»
        тут гірше, ніж не відкрити. Не задала — як раніше, система; а якщо
        системі нічим (портативний Blender без реєстрації) — найновіший
        знайдений, замість «Could not open the file» із уже зайнятим файлом.
        """
        custom = self.conf.get("blender_paths") or {}
        rule = self._blender_rule()
        if rule["version"]:
            exe = blender.find(rule["version"], custom)
            if not exe:
                raise sc.SvnError("%s works in Blender %s, and it is not installed "
                                  "on this computer." % (self._who(rule), rule["version"]))
            return exe
        if not desktop.WINDOWS or desktop.default_app(".blend"):
            return None
        exe = blender.newest(custom)
        if not exe:
            raise sc.SvnError("There is no Blender on this computer to open it with.")
        return exe

    def blender_check(self):
        """Для інтерфейсу, ДО «Lock and open»: чи є чим відкрити .blend."""
        out = self._blender_rule()
        try:
            out.update(missing=False, exe=self._blender_for_open())
        except sc.SvnError as e:
            out.update(missing=True, exe=None, why=str(e))
        return out

    def blender_info(self):
        """Для вікна «Blender…»: версія студії, чим відкриється, що тут стоїть."""
        info = self.blender_check()
        s = self.server_status()
        custom = self.conf.get("blender_paths") or {}
        info.update(system=desktop.default_app(".blend"),
                    installed=sorted(blender.everything(custom), key=blender.vkey),
                    custom=dict(custom), windows=desktop.WINDOWS,
                    admin_page=s.get("admin_page") if s.get("ok") else None)
        return info

    def choose_blender(self):
        """Людина показує свій Blender (портативний, не з інсталятора).

        Версію питаємо в самого Blender'а. Не та, що в студії, — не беремо:
        інакше «показав, де Blender» тихо обійшло б правило студії.
        """
        if desktop.MAC:
            r = window.create_file_dialog(webview.OPEN_DIALOG, directory="/Applications")
        else:
            r = window.create_file_dialog(webview.OPEN_DIALOG,
                                          file_types=("Programs (*.exe)",))
        exe = r[0] if isinstance(r, (list, tuple)) else r
        if not exe:
            return None
        exe = str(exe)
        name = os.path.basename(exe.rstrip("/\\")).lower()
        if not (name in ("blender.exe", "blender-launcher.exe", "blender") or
                (desktop.MAC and name.startswith("blender") and name.endswith(".app"))):
            raise sc.SvnError("That is not Blender — pick blender.exe.")
        ver = blender.probe(exe)
        if not ver:
            raise sc.SvnError("Could not find out which Blender that is.")
        rule = self._blender_rule()
        if rule["version"] and ver != rule["version"]:
            raise sc.SvnError("That is Blender %s — %s works in %s."
                              % (ver, self._who(rule).lower(), rule["version"]))
        self.conf.setdefault("blender_paths", {})[ver] = exe
        save_conf(self.conf)
        return "Blender %s will open from %s" % (ver, exe)

    def blender_download(self):
        """Сторінка завантаження саме потрібної версії — адреса складається тут."""
        if not desktop.open_path(blender.download_page(self._blender_rule()["version"])):
            raise sc.SvnError("Could not open the browser")
        return True

    def reveal(self, path):
        """Показати файл у провіднику системи, виділивши саме його."""
        full = ex.inside(self._wc(), path)
        return desktop.reveal(full) or desktop.open_path(os.path.dirname(full))

    def local_only(self):
        """«Not on the server»: усе в теці проєкту, чого немає на сервері."""
        return self._reading(sc.local_only, self._wc())

    def recycle_junk(self, group):
        """Прибрати в Кошик мотлох однієї групи («backups» чи «temp»).

        Що саме прибирати, вирішує НЕ інтерфейс: перелік береться наново, тут,
        і в Кошик іде лише те, що й зараз — мотлох, дозволений до прибирання.
        Нове, ще не здане, сюди не потрапляє ніколи."""
        if group not in ("backups", "temp"):
            raise sc.SvnError("Only Blender backups and temporary files can be "
                              "moved to the %s from here." % desktop.TRASH)
        wc = self._wc()

        def work():
            data = sc.local_only(wc, cap=None)
            rows = [r for g in data["groups"] if g["id"] == group
                    for r in g["rows"] if r.get("recyclable")]
            if not rows:
                return "There is nothing to move to the %s." % desktop.TRASH
            full = {ex.inside(wc, r["path"]): r for r in rows}
            left = set(desktop.to_recycle_bin(list(full)))
            gone = [r for f, r in full.items() if f not in left]
            size = sum(r["bytes"] for r in gone)
            n = sum(r["files"] or 1 for r in gone)      # службова тека — багато файлів
            activity("recycle %s %s: %d file(s), %s%s" % (
                (self._proj() or {}).get("name") or "?", group, n,
                human_size(size), "; stayed: %d" % len(left) if left else ""))
            out = ("Moved %d file%s (%s) to the %s." % (
                n, "" if n == 1 else "s", human_size(size),
                desktop.TRASH)
                if gone else "Nothing was moved.")
            if left:
                out += (" 1 file stayed where it was — the %s was not "
                        "available for it, or it is in use." % desktop.TRASH
                        if len(left) == 1 else
                        " %d files stayed where they were — the %s was "
                        "not available for them, or they are in use."
                        % (len(left), desktop.TRASH))
            return out

        return self._guard(work)

    def list_new_folder(self, path):
        """Вміст кинутої теки — коли її розгорнули в списку."""
        wc = self._wc()
        full = os.path.join(wc, path.replace("/", os.sep))
        if not os.path.isdir(full):
            raise sc.SvnError("This folder is no longer there.")
        return sc.list_new(wc, path)

    def do_lock(self, paths):
        u, p = self._creds()
        return self._lock_explained(self._wc(), paths, u, p)

    def _lock_explained(self, wc, paths, u, p):
        """Лок — а якщо сервер відмовив без пояснень, пояснюємо задачами.

        Хук м'якого локу пише, чий це файл, і svn доносить цей текст сам —
        тоді приходить RuleError, і додати нічого. Але якщо текст загубився
        дорогою (голе «403 Forbidden»), людина лишилася б із відмовою без
        причини. Причину ми знаємо самі: задача на цьому файлі призначена
        комусь іншому. Лише тоді, коли відмова справді схожа на правило —
        інакше «призначено olena» підмінило б зовсім іншу біду.
        """
        try:
            return self._guard(sc.lock, wc, paths, username=u, password=p,
                               me=u)
        except sc.RuleError:
            raise
        except sc.SvnError as e:
            why = self._assigned_elsewhere(paths, "lock")
            if why and re.search(r"\b403\b|Forbidden|hook", e.raw or "", re.I):
                raise sc.RuleError(why, e.raw)
            raise

    def _assigned_elsewhere(self, paths, verb):
        """Той самий текст, що пише хук м'якого локу, — з відомих нам задач.

        І за тим самим правилом (server_api.owners — дзеркало серверного), і
        в тому самому вигляді: «шлях — люди (Тип, Статус; …)», бо на одному
        файлі може стояти кілька поточних кроків.
        """
        me = self.c.get("username")
        tasks = ((self._tasks.get(self.c.get("id")) or {}).get("out")
                 or {}).get("tasks") or []
        problems = []
        for path in paths:
            people, current = srv.owners(tasks, path)
            if people and me not in people:
                problems.append((path, people, current))
        if not problems:
            return None
        lines = ["These files are assigned to someone else:"]
        for path, people, current in problems[:10]:
            what = "; ".join("%s, %s" % (t["type"] or "task", t["status_name"])
                             for t in current)
            lines.append("  %s — %s (%s)" % (path, ", ".join(sorted(people)), what))
        if len(problems) > 10:
            lines.append("  … and %d more" % (len(problems) - 10))
        lines.append("Only the assignee or a supervisor can %s them. Ask a "
                     "supervisor to reassign the task." % verb)
        return "\n".join(lines)

    def do_unlock(self, paths):
        u, p = self._creds()
        return self._guard(sc.unlock, self._wc(), paths, username=u, password=p)

    def folder_stats(self, path):
        """Скільки в теці файлів, скільки вже наші, скільки чужі.

        Питаємо ДО дії, щоб у діалозі стояли справжні числа, а не обіцянка."""
        if self.busy.is_set():
            raise sc.SvnError("Please wait — a transfer is in progress.")
        wc, (u, p) = self._wc(), self._creds()
        items = sc.files_under(wc, path, remote=True, username=u, password=p)
        return {"total": len(items),
                "mine": sum(1 for i in items if i["mine"]),
                "others": sorted({i["other"] for i in items if i["other"]}),
                "others_n": sum(1 for i in items if i["other"])}

    def lock_folder(self, path):
        u, p = self._creds()

        def work():
            r = sc.lock_folder(self._wc(), path, me=u, username=u, password=p,
                               progress=self._tick)
            msg = "Locked %d of %d files in this folder." % (r["mine"], r["total"])
            if r["others"]:
                who = sorted(set(v for v in r["others"].values() if v))
                msg += (" %d could not be locked — held by %s."
                        % (len(r["others"]), ", ".join(who) or "somebody else"))
            if r.get("refused"):
                # Вікном, а не тостом: пояснення від сервера — на кілька
                # рядків, і воно каже, до кого йти по решту файлів.
                raise sc.RuleError(msg + "\n\n" + r["refused"])
            return msg

        return self._guard(work)

    def unlock_folder(self, path):
        u, p = self._creds()

        def work():
            r = sc.unlock_folder(self._wc(), path, username=u, password=p,
                                 progress=self._tick)
            msg = "Released %d files." % r["released"]
            if r["left"]:
                msg += " %d could not be released." % r["left"]
            return msg

        return self._guard(work)

    def do_revert(self, paths):
        self._guard(sc.revert, self._wc(), paths)
        return "Changes discarded"

    def do_resolve(self, paths, keep_mine=True, choice=None):
        """Вивести файл із конфлікту — з рятувальною копією ПЕРЕД тим.

        Копії тут раніше не було зовсім. «Take my colleague's version» стирала
        день роботи безповоротно: .mine svn прибирає тим самим викликом, тож
        повернути її було нізвідки.

        Вид конфлікту з'ясовуємо тут, а не в інтерфейсі: команда, що виводить
        із деревʼяного конфлікту, інша, ніж для текстового, і помилка тут
        мовчазна — файл просто лишається в конфлікті.
        """
        wc = self._wc()
        choice = choice or ("mine" if keep_mine else "theirs")

        def work():
            rows = {f["path"]: f for f in sc.status(wc)}
            kinds = {k: f.get("conflict_kind") for k, f in rows.items()}
            saved = 0
            for path in paths:
                if kinds.get(path) == "moved" and choice == "theirs":
                    # «Повернути як було»: перенос скасовується цілком, старе
                    # місце бере версію колеги, а твоя копія з нового місця
                    # їде в «Safety copies» (див. svn_client.undo_move).
                    if sc.undo_move(wc, path, rows[path].get("moved_to"), RESCUE):
                        saved += 1
                    continue
                if choice != "working" and sc.rescue_copy(wc, path, RESCUE):
                    saved += 1
                sc.resolve_conflict(wc, path, kinds.get(path), choice)
            if choice == "working":
                return "Kept the file exactly as it is on your disk now"
            msg = "Conflict resolved"
            if saved:
                msg += (". A copy of the file as it was a moment ago is in "
                        "“Safety copies”")
            return msg

        return self._guard(work)

    def do_cleanup(self):
        return self._guard(sc.cleanup, self._wc())

    # --- відкіт історії на сервері (див. sc.RolledBackError) ---
    def rollback_plan(self):
        """Що лікуватиме «Repair this copy» — для вікна згоди: скільки
        файлів, скільки качати, чи доведеться перекачати копію цілком."""
        wc, (u, p) = self._wc(), self._creds()
        return self._guard(sc.rollback_plan, wc, username=u, password=p)

    def do_repair_rollback(self):
        """Вилікувати копію після відкоту історії. Жоден файл на диску не
        змінюється: де він відрізняється від сервера — стає зміною."""
        wc, (u, p) = self._wc(), self._creds()

        def work():
            r = sc.repair_rollback(wc, username=u, password=p,
                                   progress=self._tick, me=u)
            plan = r["plan"]
            if not (plan["full"] or plan["nodes"]):
                return ("This copy is in step with the server — there was "
                        "nothing to repair.")
            activity("repair after rollback %s: server at r%s, copy had r%s; "
                     "%s; kept %d file(s)%s%s" % (
                         (self._proj() or {}).get("name") or "?", plan["head"],
                         plan["newest"], "downloaded again" if plan["full"]
                         else "fixed " + ", ".join(plan["nodes"][:5]),
                         r["kept"],
                         "; locks not taken back: " + ", ".join(r["lost_locks"])
                         if r["lost_locks"] else "",
                         "; LEFT IN RESCUE: " + ", ".join(r["left"])
                         if r["left"] else ""))
            out = ("Repaired — the project was downloaded again. Your files "
                   "stayed exactly as they were" if plan["full"] else
                   "Repaired. %s exactly as %s" % (
                       "1 file stayed" if r["kept"] == 1
                       else "%d files stayed" % r["kept"],
                       "it was" if r["kept"] == 1 else "they were"))
            out += ("; whatever differs from commit %s is in Changes — "
                    "submit it again or discard it." % plan["head"])
            if r["lost_locks"]:
                out += (" Lock again before you keep editing: "
                        + ", ".join(os.path.basename(x) for x in r["lost_locks"])
                        + ".")
            if r["left"]:
                out += (" Some files could not be put back — they are safe in "
                        + os.path.dirname(r["left"][0]) + ".")
            return out

        out = self._guard(work)
        self._tidy_soon()                 # оригінали відкочених версій — геть
        return out

    def revision_files(self, rev):
        """Список того, що змінилося в коміті — для правої панелі History."""
        u, p = self._creds()
        return self._reading(sc.revision_files, self._wc(), rev,
                             username=u, password=p)

    def get_log(self):
        u, p = self._creds()
        try:
            return sc.log(self._wc(), username=u, password=p)
        except sc.SvnError:
            return []

    # --- історія й відкат окремого файлу ---
    def file_history(self, path):
        wc, (u, p) = self._wc(), self._creds()

        def work():
            rows = sc.file_log(wc, path, username=u, password=p)
            st = {f["path"]: f for f in sc.status(wc, me=u)}
            f = st.get(path, {})
            # На якій ревізії стоїть сам файл у копії. Версія, яка в людини, —
            # найновіша з історії, не новіша за неї: «ось ця — у тебе». Питаємо
            # копію, а не сервер, тож це миттєво й без мережі.
            try:
                base = int(sc.file_info(wc, path)["rev"])
            except (sc.SvnError, TypeError, ValueError, KeyError):
                base = None
            return {
                "path": path, "rows": rows, "base": base,
                # відкат поверх незданих змін знищив би їх безповоротно:
                # у pristine лежить BASE, а цих байтів не було ніде
                "dirty": f.get("status") in ("modified", "added", "replaced"),
                "conflicted": f.get("status") == "conflicted",
                "locked_by": (f.get("lock_owner")
                              if f.get("lock_owner") and not f.get("lock_mine")
                              else None),
                "binary": bool(f.get("binary")) or path.lower().endswith(sc.BINARY_EXT),
            }

        return self._reading(work)

    def restore_version(self, path, rev):
        wc, (u, p) = self._wc(), self._creds()

        def work():
            st = {f["path"]: f for f in sc.status(wc, me=u)}
            f = st.get(path, {})
            if f.get("status") in ("modified", "added", "replaced"):
                raise sc.SvnError(
                    "This file has changes you haven’t submitted. Submit "
                    "them or discard them first — otherwise they are gone "
                    "for good.")
            if f.get("status") == "conflicted":
                raise sc.SvnError("Sort out the conflict in this file first.")
            res = sc.restore_revision(wc, path, rev, me=u, username=u,
                                      password=p, rescue_dir=RESCUE,
                                      progress=self._tick)
            msg = ("Done: the file is now the version from commit %s. This "
                   "is NOT on the server yet — click “Submit”." % rev)
            if res.get("was_named") and os.path.basename(res["was_named"]) \
                    != os.path.basename(path):
                msg += (" Back then it was called “%s”."
                        % os.path.basename(res["was_named"]))
            return msg

        return self._guard(work)

    def restore_many(self, rev, items):
        """Повернути кілька файлів до стану з коміту rev.

        ДВА РІЗНІ ВИПАДКИ, і плутати їх не можна:
        * файл у тому коміті ІСНУВАВ (додали чи змінили) — беремо саме rev;
        * файл у тому коміті ВИДАЛИЛИ — у rev його вже немає, брати треба
          rev-1. Інакше людина тисне «повернути» на видаленому файлі й дістає
          «file not found» на дію, яка звучить як «поверни мені його».

        І два різні способи повернення: якщо файл зараз лежить на диску —
        перезаписуємо його вміст (restore_revision, з локом і рятувальною
        копією). Якщо його в копії немає — воскрешаємо через svn copy, бо
        тільки copy тягне за собою історію; cat зробив би файл без роду.

        Один невдалий файл не зупиняє решту: у пачці з тридцяти двох
        обов'язково знайдеться один із неданими змінами, і кидати через нього
        всю роботу — знущання.
        """
        wc, (u, p) = self._wc(), self._creds()
        items = [i for i in (items or []) if isinstance(i, dict) and i.get("path")]
        if not items:
            raise sc.SvnError("Nothing was picked")

        def work():
            try:
                rev_i = int(rev)
            except (TypeError, ValueError):
                raise sc.SvnError("This commit cannot be read")

            # Воскресіння через copy падає з «файл уже існує», якщо копія
            # відстала, тож оновлюємось один раз наперед — але лише коли
            # справді є що воскрешати.
            if any(i.get("action") == "D" or not os.path.exists(
                    os.path.join(wc, i["path"].replace("/", os.sep)))
                   for i in items):
                try:
                    sc.update(wc, username=u, password=p, progress=self._tick)
                except sc.SvnError:
                    pass

            st = {f["path"]: f for f in sc.status(wc, me=u)}
            done, skipped = [], []
            for it in items:
                path = it["path"]
                take = rev_i - 1 if it.get("action") == "D" else rev_i
                if take < 1:
                    skipped.append("%s — there is nothing before that commit"
                                   % path)
                    continue
                f = st.get(path, {})
                if f.get("status") in ("modified", "added", "replaced"):
                    skipped.append("%s — you have unsubmitted changes in it"
                                   % path)
                    continue
                if f.get("status") == "conflicted":
                    skipped.append("%s — sort out its conflict first" % path)
                    continue
                # ЧОМУ НЕ os.path.isfile. Наше `svn delete` іде з --keep-local
                # (інакше зникає 8.3-псевдонім, і файл з апострофом U+02BC уже
                # не назвати в наступному коміті). Тож після видалення байти
                # ЛИШАЮТЬСЯ на диску, а запис у svn зникає — і рішення «файл
                # на місці, отже перезаписуємо» веде до «svn could not find
                # this file». Питаємо не диск, а svn.
                cur = (st.get(path) or {}).get("status")
                full = os.path.join(wc, path.replace("/", os.sep))
                try:
                    if cur == "unversioned":
                        # байти є, але svn їх не знає: рятуємо й прибираємо з
                        # дороги, інакше copy впреться в «файл уже там»
                        sc.rescue_copy(wc, path, RESCUE)
                        os.chmod(full, 0o666)
                        os.unlink(full)
                        sc.restore_deleted(wc, path, take,
                                           username=u, password=p)
                    elif os.path.isfile(full) and cur != "deleted":
                        sc.restore_revision(wc, path, take, me=u, username=u,
                                            password=p, rescue_dir=RESCUE,
                                            progress=self._tick)
                    else:
                        sc.restore_deleted(wc, path, take,
                                           username=u, password=p)
                    done.append(path)
                except (sc.SvnError, OSError) as e:
                    skipped.append("%s — %s" % (path, e))

            if not done:
                raise sc.SvnError("Nothing was brought back:\n"
                                  + _bullets(skipped))
            msg = ("%d file%s brought back to how they were in commit %s. "
                   "This is NOT on the server yet — click “Submit”."
                   % (len(done), "" if len(done) == 1 else "s", rev_i))
            if skipped:
                msg += ("\n\nLeft alone:\n" + _bullets(skipped))
            return msg

        return self._guard(work)

    def save_version_as(self, path, rev):
        """Покласти стару версію окремим файлом — найбезпечніша дія."""
        wc, (u, p) = self._wc(), self._creds()
        stem, ext = os.path.splitext(os.path.basename(path))
        suggest = "%s (commit %s)%s" % (stem, rev, ext)
        r = window.create_file_dialog(webview.SAVE_DIALOG,
                                      directory=wc, save_filename=suggest)
        dest = r[0] if isinstance(r, (list, tuple)) else r
        if not dest:
            return None

        def work():
            sc.save_revision_as(wc, path, rev, dest, username=u, password=p,
                                progress=self._tick)
            return "Saved as a separate copy: %s" % dest

        return self._guard(work)

    # ІНТЕРФЕЙС ЦИХ ДВОХ НЕ КЛИЧЕ — і це навмисно, а не забуто.
    #
    # Був окремий екран «що зникло»: 200 комітів від початку, лише те, що досі
    # відсутнє. Його прибрали, бо на живому проєкті він не показав жодного
    # випадку, заради якого існував, а місце в інтерфейсі коштує щодня. Але
    # питання, на яке він відповідав, нікуди не поділося: «файл зник, а коли —
    # не знаю». Історія бачить лише 40 останніх комітів і вимагає знати, у
    # якому саме шукати.
    #
    # Тож код лишається робочим і перевіреним. Якщо хтось скаже «я загубив
    # файл і не можу знайти» — повернути екран коштує десяток рядків у
    # ui/app.js. Видалити це зараз означало б писати те саме вдруге.
    def list_deleted(self):
        wc, (u, p) = self._wc(), self._creds()

        def work():
            return sc.deleted_files(wc, username=u, password=p)

        return self._guard(work)

    def restore_deleted(self, path, rev):
        wc, (u, p) = self._wc(), self._creds()

        def work():
            sc.update(wc, username=u, password=p,   # інакше «файл уже існує»
                      progress=self._tick)
            name = sc.restore_deleted(wc, path, rev, username=u, password=p)
            return ("“%s” is back. This is NOT on the server yet "
                    "— click “Submit”." % name)

        return self._guard(work)

    def open_folder(self):
        return desktop.open_path(self._wc())

    def open_rescue(self):
        try:
            os.makedirs(RESCUE, exist_ok=True)
            desktop.open_path(RESCUE)
            return True
        except Exception:
            return False

    def pick_folder(self):
        r = window.create_file_dialog(webview.FOLDER_DIALOG)
        return r[0] if r else None


window = None
_updating = False       # іде підміна: закриття тоді не треба зупиняти
api = None


def _on_closing():
    """Не дати закрити вікно посеред передачі — це псує робочу копію."""
    if _updating:
        return True
    if api is not None and api.busy.is_set():
        desktop.message_box("APSVN",
                            "A transfer is in progress. Please wait — "
                            "closing now could damage the project.", warn=True)
        return False
    return True


if __name__ == "__main__":
    try:
        api = Api()
        # min_size: панелі підлаштовуються під ширину (clamp у style.css), але
        # нижче 900x600 список файлів між ними стискався б до кількох літер —
        # тож вужче вікно просто не стягується (без цього ліміт був 200x100).
        window = webview.create_window(
            "APSVN", os.path.join(APP_DIR, "ui", "index.html"),
            js_api=api, width=1180, height=760, min_size=(900, 600),
            background_color="#0f1115")
        try:
            window.events.closing += _on_closing
        except Exception:
            pass
        # Іконку ставимо ПІСЛЯ того, як вікно з'явилось: до того шукати нема
        # чого. pywebview кличе цю функцію вже з піднятим інтерфейсом.
        def _dress():
            for _ in range(20):            # вікно з'являється не миттєво
                if desktop.set_window_icon("APSVN",
                                           os.path.join(APP_DIR, "ui", "apsvn.ico")):
                    return
                time.sleep(0.25)

        webview.start(_dress)
    except SystemExit:
        raise
    except Exception:
        fatal("unexpected error", "APSVN could not continue.",
              traceback.format_exc())
