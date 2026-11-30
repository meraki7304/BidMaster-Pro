"""采集运行守卫：熔断器、拟人化低频节奏器、合规门禁感知与可选浏览器进程树防泄漏守卫。"""
from __future__ import annotations

import asyncio
import ctypes
import datetime
import importlib.util
import logging
import os
import random
import re
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from typing import Any, Iterator

logger = logging.getLogger(__name__)

# 常见人机验证 / 访问门禁特征（命中时立即合规中止，绝不绕过）
_CAPTCHA_OR_GATE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("触发站点安全验证/滑块门禁", re.compile(r"(安全验证|滑动验证|拖动滑块|请完成下方验证|人机验证|waf_verify|geetest|nc_1_n1z)", re.I)),
    ("站点要求输入验证码", re.compile(r"<input[^>]+placeholder=[\"'][^\"']*验证码[^\"']*[\"']", re.I)),
    ("需配置合法供应商登录会话", re.compile(r"(supplierLogin|请先登录供应商账号|登录后查看公告详情)", re.I)),
)

_SCRIPT_STYLE_COMMENT_RE = re.compile(
    r"<script\b[^>]*>.*?</script>|<style\b[^>]*>.*?</style>|<!--.*?-->",
    re.I | re.S,
)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_LISTING_FEATURE_RE = re.compile(r"(公告|招标|采购|公示|磋商|中标)")


def detect_compliance_gate(html_or_text: str | None, final_url: str = "") -> str | None:
    """检测目标响应是否处于验证码、人机挑战或登录门禁保护下。"""
    if "supplierlogin" in (final_url or "").lower():
        return "需配置合法供应商登录会话"
    raw = (html_or_text or "")[:120000]
    if not raw:
        return None
    # 先剥离 <script>、<style> 和 HTML 注释，避免 <head> 中脚本名（如 geetest.js）误伤正常公开页
    cleaned = _SCRIPT_STYLE_COMMENT_RE.sub(" ", raw)
    plain_text = " ".join(_HTML_TAG_RE.sub(" ", cleaned).split())
    # 正常公开详情页或公开列表页纯文本充足时，不因页头隐藏登录弹窗误报门禁
    if len(plain_text) > 1500:
        if "采购人" in plain_text or "招标人" in plain_text or "预算" in plain_text:
            return None
        if len(_LISTING_FEATURE_RE.findall(plain_text)) >= 5:
            return None
    sample = cleaned[:25000]
    for reason, pat in _CAPTCHA_OR_GATE_PATTERNS:
        if pat.search(sample):
            return reason
    return None


class CircuitBreaker:
    """节点连续失败熔断器：连续失败超阈值后冷却暂停，保护目标站点与本机队列。"""

    def __init__(self, limit: int = 3, cooldown_seconds: int = 900) -> None:
        self.limit = max(1, limit)
        self.cooldown = datetime.timedelta(seconds=max(10, cooldown_seconds))
        self.failures: dict[str, int] = {}
        self.open_until: dict[str, datetime.datetime] = {}
        self.last_error: dict[str, str] = {}

    def allow(self, key: str, now: datetime.datetime | None = None) -> bool:
        moment = now or datetime.datetime.now()
        until = self.open_until.get(key)
        return until is None or moment >= until

    def record_success(self, key: str) -> None:
        self.failures[key] = 0
        self.open_until.pop(key, None)
        self.last_error.pop(key, None)

    def record_failure(self, key: str, error: str = "", now: datetime.datetime | None = None) -> int:
        moment = now or datetime.datetime.now()
        count = self.failures.get(key, 0) + 1
        self.failures[key] = count
        if error:
            self.last_error[key] = error[:200]
        if count >= self.limit:
            self.open_until[key] = moment + self.cooldown
        return count

    def reset(self, key: str | None = None) -> None:
        if key:
            self.failures.pop(key, None)
            self.open_until.pop(key, None)
            self.last_error.pop(key, None)
        else:
            self.failures.clear()
            self.open_until.clear()
            self.last_error.clear()

    def status_of(self, key: str, now: datetime.datetime | None = None) -> dict[str, Any]:
        moment = now or datetime.datetime.now()
        until = self.open_until.get(key)
        is_open = until is not None and moment < until
        return {
            "failures": self.failures.get(key, 0),
            "circuit_open": is_open,
            "open_until": until.isoformat() if is_open and until else None,
            "last_error": self.last_error.get(key, ""),
        }


GLOBAL_BREAKER = CircuitBreaker(limit=3, cooldown_seconds=600)


PACES: dict[str, dict[str, tuple[float, float]]] = {
    "fast": {"page": (0.3, 0.7), "detail": (0.2, 0.5), "rest": (1.5, 3.0), "every": (12, 18)},
    "normal": {"page": (1.0, 2.2), "detail": (0.8, 1.8), "rest": (4.0, 8.0), "every": (8, 14)},
    "calm": {"page": (2.5, 5.0), "detail": (2.0, 4.0), "rest": (10.0, 20.0), "every": (6, 10)},
}


class CrawlPacer:
    """异步礼貌限流器：随机化翻页与详情抓取间隔，避免高频固定频率打扰目标服务器。"""

    def __init__(self, pace: str = "normal") -> None:
        self.pace = pace if pace in PACES else "normal"
        self._done = 0
        self._rest_every = 0

    def next_delay(self, kind: str = "detail", rand: Any = None) -> float:
        r = rand or random
        spec = PACES[self.pace]
        low, high = spec.get(kind, spec["detail"])
        delay = r.uniform(low, high)
        self._done += 1
        if self._rest_every <= 0:
            e_low, e_high = spec["every"]
            self._rest_every = r.randint(int(e_low), int(e_high))
        if self._done >= self._rest_every:
            r_low, r_high = spec["rest"]
            delay += r.uniform(r_low, r_high)
            self._done = 0
            e_low, e_high = spec["every"]
            self._rest_every = r.randint(int(e_low), int(e_high))
        return delay

    async def wait(self, kind: str = "detail") -> None:
        seconds = self.next_delay(kind)
        if seconds > 0:
            await asyncio.sleep(seconds)


def _infer_browser_type(path: str) -> str:
    low = (path or "").lower()
    if "msedge" in low or "edge" in os.path.basename(low):
        return "edge"
    return "chrome"


def find_browser_binary() -> tuple[str, str]:
    """探测本机可用的 Chrome/Chromium 或 Edge 浏览器（兼容 macOS、Windows 与 Linux），返回 (browser_type, path)。"""
    for env_name in ("BROWSER_PATH", "CHROME_PATH"):
        env_path = os.environ.get(env_name, "").strip()
        if env_path and os.path.isfile(env_path):
            return _infer_browser_type(env_path), env_path

    chrome_candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        os.path.expanduser("~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        os.path.expanduser("~/Applications/Chromium.app/Contents/MacOS/Chromium"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
        "/usr/bin/google-chrome",
        "/usr/bin/chromium-browser",
        "/usr/bin/chromium",
        shutil.which("google-chrome") or "",
        shutil.which("chromium") or "",
        shutil.which("chromium-browser") or "",
    ]
    for path in chrome_candidates:
        if path and os.path.isfile(path):
            return "chrome", path

    edge_candidates = [
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        os.path.expanduser("~/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe"),
        "/usr/bin/microsoft-edge",
        shutil.which("microsoft-edge") or "",
        shutil.which("msedge") or "",
    ]
    for path in edge_candidates:
        if path and os.path.isfile(path):
            return "edge", path

    return "", ""


def find_chrome_binary() -> str:
    """兼容旧签名：返回探测到的浏览器可执行文件路径（Chrome 优先，其次 Edge）。"""
    _browser_type, path = find_browser_binary()
    return path


def is_browser_available() -> dict[str, Any]:
    has_selenium = importlib.util.find_spec("selenium") is not None
    browser_type, browser_path = find_browser_binary()
    return {
        "available": bool(has_selenium and browser_path),
        "selenium_installed": has_selenium,
        "chrome_found": bool(browser_path),
        "chrome_path": browser_path,
        "browser_type": browser_type or "",
    }


def _kill_process_tree(pid: int) -> None:
    if not pid:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(int(pid)), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        try:
            os.kill(int(pid), 15)
        except OSError:
            pass


def _bind_windows_job_object(pids: list[int]) -> int | None:
    """使用 ctypes 绑定 Windows Job Object（KILL_ON_JOB_CLOSE），防止宿主异常退出残留僵尸浏览器进程。"""
    if os.name != "nt" or not pids:
        return None
    try:
        kernel32 = ctypes.windll.kernel32
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.c_uint32),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.c_uint32),
                ("SchedulingClass", ctypes.c_uint32),
            ]

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000, JobObjectExtendedLimitInformation = 9
        info.BasicLimitInformation.LimitFlags = 0x00002000
        kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))

        # PROCESS_SET_QUOTA (0x0100) | PROCESS_TERMINATE (0x0001)
        for pid in pids:
            proc = kernel32.OpenProcess(0x0101, False, int(pid))
            if proc:
                try:
                    kernel32.AssignProcessToJobObject(job, proc)
                finally:
                    kernel32.CloseHandle(proc)
        return int(job)
    except Exception:
        return None


@contextmanager
def guarded_browser_session(headless: bool = True) -> Iterator[Any]:
    """受进程树守卫保护的可选 Selenium 浏览器会话（自动兼容 Chrome 与 Windows 自带 Edge）。"""
    from selenium import webdriver
    from selenium.webdriver.chrome.options import Options as ChromeOptions
    from selenium.webdriver.edge.options import Options as EdgeOptions

    browser_type, browser_bin = find_browser_binary()
    profile_dir = tempfile.mkdtemp(prefix="bmp-tender-browser-")

    def _apply_common_options(opts: Any) -> None:
        opts.add_argument("--disable-blink-features=AutomationControlled")
        opts.add_argument("--no-sandbox")
        opts.add_argument("--disable-dev-shm-usage")
        opts.add_argument("--disable-gpu")
        opts.add_argument("--window-size=1920,1080")
        opts.add_argument(f"--user-data-dir={profile_dir}")
        opts.add_argument("--lang=zh-CN")
        opts.add_experimental_option("excludeSwitches", ["enable-automation", "enable-logging"])
        if headless:
            opts.add_argument("--headless=new")

    driver = None
    pids: list[int] = []
    job_handle: int | None = None
    try:
        if browser_type == "edge":
            options = EdgeOptions()
            _apply_common_options(options)
            if browser_bin:
                options.binary_location = browser_bin
            driver = webdriver.Edge(options=options)
        else:
            options = ChromeOptions()
            _apply_common_options(options)
            if browser_bin:
                options.binary_location = browser_bin
            driver = webdriver.Chrome(options=options)

        driver.set_page_load_timeout(35)
        svc = getattr(driver, "service", None)
        proc = getattr(svc, "process", None)
        if proc and getattr(proc, "pid", None):
            pids.append(int(proc.pid))
        job_handle = _bind_windows_job_object(pids)
        yield driver
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass
        for pid in pids:
            _kill_process_tree(pid)
        if job_handle and os.name == "nt":
            try:
                ctypes.windll.kernel32.CloseHandle(job_handle)
            except Exception:
                pass
        shutil.rmtree(profile_dir, ignore_errors=True)
