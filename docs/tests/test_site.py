"""Playwright end-to-end test of the Malmun website against a LOCAL Worker (no real network, no real sign-in).

Run:  ~/projects/ai-tool-venv/bin/python docs/tests/test_site.py

* server/test/fixture.mjs starts `wrangler dev --local` with a FAKE vocab API and fake Google keys and seeds
  10 words (6 with sentences and silent mp3s). Nothing here reaches the real vocab API or Anki.
* The files of docs/ (exactly what GitHub Pages serves) are served over a local static server at /korean-srs/.
* Firebase modules and the jsDelivr update light are answered by page routes; the fake sign-in hands the app a
  real, locally signed Firebase-format token that the local Worker accepts.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parent.parent.parent
DOCS = REPO / "docs"
UPDATE_JS = Path.home().joinpath("projects/pages-common/update.js").read_text()
KO = {"shovel": "삽", "to dig": "파다", "to choose, pick": "고르다", "to choose (formal)": "선택하다", "apple": "사과",
      "pear": "배", "moon": "달", "star": "별", "desk": "책상", "chair": "의자"}

failures = []


def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        failures.append(label)


# ---------------------------------------------------------------- fakes
FAKE_APP = "export function initializeApp(c, n) { return { n }; }"
FAKE_AUTH = """
export const browserLocalPersistence = {}, browserPopupRedirectResolver = {};
export class GoogleAuthProvider {}
const listeners = [];
const auth = { currentUser: null };
function user(raw) { return raw && { ...raw, getIdToken: async () => window.__idToken }; }
function set(raw) {
  if (raw) localStorage.setItem('fake:user', JSON.stringify(raw)); else localStorage.removeItem('fake:user');
  auth.currentUser = user(raw);
  for (const l of listeners) l(auth.currentUser);
}
export function initializeAuth() { return auth; }
export function onAuthStateChanged(a, cb) {
  listeners.push(cb);
  setTimeout(() => { auth.currentUser = user(JSON.parse(localStorage.getItem('fake:user') || 'null')); cb(auth.currentUser); }, 30);
}
export async function signInWithPopup() { set(window.__popupUser); }
export async function signOut() { set(null); }
"""
SPY = """
window.__plays = [];
HTMLMediaElement.prototype.play = function () { window.__plays.push({ rate: this.playbackRate, src: this.src }); return Promise.resolve(); };
"""
ALEX = {"uid": "u-alex", "email": "octopus0246@gmail.com"}


def fulfiller(body):
    return lambda route: route.fulfill(status=200, content_type="text/javascript", body=body)


def start_fixture():
    proc = subprocess.Popen(["node", "test/fixture.mjs", str(DOCS / "tests" / "silent.mp3")], cwd=REPO / "server",
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    box = {}

    def reader():
        for line in proc.stdout:
            if line.startswith("READY "):
                box["info"] = json.loads(line[6:])
                return
            box.setdefault("log", []).append(line)

    threading.Thread(target=reader, daemon=True).start()
    for _ in range(300):
        if "info" in box:
            return proc, box["info"]
        if proc.poll() is not None:
            break
        time.sleep(0.5)
    proc.kill()
    raise SystemExit("fixture did not start:\n" + "".join(box.get("log", [])))


class Handler(SimpleHTTPRequestHandler):
    """Serves docs/ under /korean-srs/ like GitHub Pages does."""

    def translate_path(self, path):
        path = path.split("?")[0].split("#")[0]
        if path.startswith("/korean-srs/"):
            path = path[len("/korean-srs"):]
        return str(DOCS) + path

    def log_message(self, *a):
        pass


def get_json(url, token=None, method="GET", body=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={**({"Authorization": f"Bearer {token}"} if token else {}), "Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


def run():
    proc, info = start_fixture()
    # (a listen backlog of 64, not the default 5: a page load asks for ~15 modules at once, and a full backlog reset one
    # now and then (ERR_CONNECTION_RESET), leaving the page stuck on "Checking sign-in…")
    ThreadingHTTPServer.request_queue_size = 64
    srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    # "localhost" (not 127.0.0.1) is the page origin; the Worker's CORS allows both.
    base = f"http://localhost:{srv.server_address[1]}/korean-srs/"
    api, ctl, atok = info["api"], info["ctl"], info["apiToken"]
    admin = lambda path, method="GET", body=None: get_json(api + path, atok, method, body)
    batch = lambda: admin("/sync/batch?limit=100")
    vocab_calls = lambda: get_json(ctl + "/vocab-calls")
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            test_all(browser, base, info, admin, batch, vocab_calls)
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        srv.shutdown()


def new_context(browser, base, info, user=ALEX, viewport=None, sw="block", touch=False):
    ctx = browser.new_context(viewport=viewport or {"width": 420, "height": 800}, service_workers=sw, has_touch=touch, is_mobile=touch)
    ctx.route("https://www.gstatic.com/firebasejs/13.0.0/firebase-app.js", fulfiller(FAKE_APP))
    ctx.route("https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js", fulfiller(FAKE_AUTH))
    ctx.route("https://cdn.jsdelivr.net/**", fulfiller(UPDATE_JS))
    init = f"window.__idToken = {json.dumps(info['token'])}; window.__popupUser = {json.dumps(ALEX)};"
    init += f"localStorage.setItem('korean-srs:api', {json.dumps(info['api'])});"
    if user:
        init += f"if (!sessionStorage.getItem('fake:init')) {{ sessionStorage.setItem('fake:init', '1'); localStorage.setItem('fake:user', {json.dumps(json.dumps(user))}); }}"
    ctx.add_init_script(init + SPY)
    return ctx


def open_app(ctx, base, errors):
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: m.type == "error" and errors.append("console: " + m.text))
    page.goto(base + "#review")  # (most tests study straight away; the home screen has its own test)
    return page


def current_ko(page):
    """The Korean answer of the spelling card on screen (looked up from its English prompt)."""
    return KO[page.inner_text("#prompt-en").strip()]


def type_and_check(page, text):
    page.fill("#typed", text)
    page.press("#typed", "Enter")
    page.wait_for_selector("#verdict")


def settle(page):
    """Waits until every answer has been sent to the Worker."""
    page.wait_for_function("document.getElementById('c-sync').textContent === 'Synced'", timeout=15000)


def drain(page, limit=60):
    """Answers cards (correct typing / listening Good) until the session-end screen shows."""
    for _ in range(limit):
        page.wait_for_selector("#extra, #refresh, #prompt-en, #show", timeout=15000)
        if page.query_selector("#extra"):
            return True
        if page.query_selector("#refresh") and not page.query_selector("#prompt-en"):
            return False
        if page.query_selector("#show"):
            page.click("#show")
        else:
            type_and_check(page, current_ko(page))
        page.click("#good")
        page.wait_for_timeout(50)
    return False


def test_all(browser, base, info, admin, batch, vocab_calls):
    errors = []

    # ---------------------------------------------------------------- phone layout (nothing is answered here)
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#typed", timeout=20000)
    dims = page.evaluate("({sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight, bsw: document.body.scrollWidth})")
    dims["wide"] = page.evaluate("[...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 0.5 && e.offsetParent).map(e => e.tagName + '#' + e.id + '.' + e.className + ' ' + e.textContent.trim().slice(0, 12) + ' ' + Math.round(e.getBoundingClientRect().left) + '-' + Math.round(e.getBoundingClientRect().right)).slice(0, 6)")
    dims["header"] = page.evaluate("[...document.querySelectorAll('header > *, #tabs a')].map(e => e.tagName + ' ' + Math.round(e.getBoundingClientRect().left) + '-' + Math.round(e.getBoundingClientRect().right))")
    check(dims["sw"] <= dims["iw"] and dims["bsw"] <= dims["iw"] and dims["sh"] <= dims["ih"], f"phone layout: no overflow or page scroll {dims}")
    box = page.eval_on_selector("#typed", "e => { const r = e.getBoundingClientRect(); return [r.top, r.bottom, r.left, r.right]; }")
    check(0 <= box[0] and box[1] <= 844 and 0 <= box[2] and box[3] <= 390, "phone layout: the type-in box is fully on screen")
    for tab in ("home", "stats", "settings", "devices"):
        page.goto(base + "#" + tab)
        page.wait_for_timeout(600)
        d = page.evaluate("({sw: document.documentElement.scrollWidth, iw: innerWidth, c: document.getElementById('screen-" + tab + "').scrollWidth, cw: document.getElementById('screen-" + tab + "').clientWidth})")
        check(d["sw"] <= d["iw"] and d["c"] <= d["cw"], f"phone layout: {tab} page has no sideways overflow")
    # The batch only gives each listening card's first sentence its word data; the alts get it from POST /sentences/words afterwards.
    alts_js = "() => (JSON.parse(localStorage.getItem('korean-srs:state')).queue || []).filter((c) => c.kind === 'listening').flatMap((c) => c.prompt.alts || [])"
    has_words = "(a) => !!a.segs === (a.sentenceId === 'sg2' || a.sentenceId === 'ss1')"
    page.wait_for_function(f"() => ({alts_js})().every({has_words})", timeout=20000)
    alts = page.evaluate(alts_js)
    check(len(alts) > 3 and page.evaluate(f"() => ({alts_js})().every({has_words})"), f"alt sentences get their word data in the background (only those that have any) {[a['sentenceId'] for a in alts if a.get('segs')]}")
    keys = page.evaluate("Object.keys(localStorage)")
    check(all(k.startswith("korean-srs:") or k.startswith("fake:") for k in keys), f"only korean-srs: localStorage keys {keys}")
    check(page.get_attribute("#version", "data-state") in ("ok", "stale", "unknown", "checking"), "version light present")
    ctx.close()

    # ---------------------------------------------------------------- spelling: hint, diff, Good / Again
    ctx = new_context(browser, base, info)
    page = open_app(ctx, base, errors)
    posts = []  # (kind-list, response json) of every /sync/reviews call
    page.on("request", lambda r: r.url.endswith("/sync/reviews") and posts.append(json.loads(r.post_data)))
    page.wait_for_selector("#typed", timeout=20000)
    first = page.inner_text("#prompt-en").strip()
    check(first == "to choose, pick" and "_" in page.get_attribute("#hint", "data-pattern"), f"spelling card shows a hint pattern when a similar word exists ({first!r}, {page.get_attribute('#hint', 'data-pattern')!r})")
    check(re.fullmatch(r"(_ )*[ㄱ-ㅎ]_( _)*", page.get_attribute("#hint", "data-pattern")) is not None, f"the hint may show just the first consonant of a syllable ({page.get_attribute('#hint', 'data-pattern')!r})")
    check(page.inner_text("#hint").strip() == "" and page.locator("#hint canvas").count() == 1 and "_" in page.get_attribute("#hint", "aria-label"), "the hint is a picture: no text in the page, the label is the pattern (no hidden syllable in it)")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/hint-web.png"))
    check(page.get_attribute("#boot", "hidden") is not None, "loading screen is hidden once signed in")
    type_and_check(page, "고루다")
    check(page.locator("#diff-typed .d-wrong").count() >= 1 and page.inner_text("#diff-answer").strip() == "고르다", "wrong answer shows the diff and the right word")
    if os.environ.get("SHOTS"): page.screenshot(path=os.environ["SHOTS"] + "/wrong.png")
    check(page.locator("#answer-panel.ok").count() == 0 and page.inner_text("#verdict") == "✗ Not quite" and page.locator("#answer-panel .ap-label").all_inner_texts() == ["You typed", "Answer"],
          "wrong answer: 'Not quite' with what you typed above the answer, not green")
    check("suggested" in page.get_attribute("#again", "class") and "suggested" not in page.get_attribute("#good", "class"), "wrong answer suggests Again")
    check("고르다 어원" in page.inner_text("#origin"), "origin is shown with the answer")
    page.keyboard.press("1")  # hotkey 1 = Again
    page.wait_for_selector("#typed")
    check(second_card_differs(page, first), "hotkey 1 (Again) rated the card and moved on")
    second = page.inner_text("#prompt-en").strip()
    type_and_check(page, KO[second])
    check("suggested" in page.get_attribute("#good", "class") and page.inner_text("#verdict") == "✓ Correct", "correct answer shows Good")
    check(page.evaluate("getComputedStyle(document.querySelector('#verdict')).color") == page.evaluate("getComputedStyle(document.querySelector('#diff-answer')).color"), "correct verdict and answer share the green")
    if os.environ.get("SHOTS"): page.screenshot(path=os.environ["SHOTS"] + "/right.png")
    check(page.eval_on_selector("#diff-answer .d-ok", "e => getComputedStyle(e).color") == page.evaluate("getComputedStyle(document.querySelector('#verdict')).color"), "correct: the word itself is green")
    check(page.locator("#answer-panel.ok").count() == 1 and page.locator("#diff-typed").count() == 0, "correct answer: one green panel with the word (the typed copy is not repeated)")
    check(page.evaluate("getComputedStyle(document.querySelector('#diff-answer')).wordBreak") == "keep-all", "answer text keeps words together")
    page.keyboard.press("2")  # hotkey 2 = Good
    page.wait_for_selector("#typed")
    third = page.inner_text("#prompt-en").strip()
    type_and_check(page, KO[third])
    page.click("#good")
    settle(page)
    answered = [first, second, third]

    # ---------------------------------------------------------------- undo x3 (online)
    for expect in (third, second, first):
        page.click("#undo")
        page.wait_for_selector("#typed")
        check(page.inner_text("#prompt-en").strip() == expect, f"undo restores {expect!r}")
    check(page.is_disabled("#undo"), "undo is disabled when there is nothing to undo")
    settle(page)
    due = {c["id"] for c in batch()["cards"] if c["kind"] == "spelling" and not c["isNew"]}
    check({KO[w] + ":spelling" for w in answered} <= due, f"after undoing and syncing, the server has the three review cards due again {sorted(due)}")
    answered_evs = [e for p in posts for e in p["events"] if e.get("kind", "review") == "review"]
    check(len(answered_evs) >= 3 and all(isinstance(e.get("ms"), int) and 0 <= e["ms"] <= 60000 for e in answered_evs), f"answered events carry ms {[e.get('ms') for e in answered_evs]}")
    kinds = [e.get("kind", "review") for p in posts for e in p["events"]]
    check(kinds.count("undo") == 3 and kinds.count("review") == 3, f"undo events were sent to the server {kinds}")

    # ---------------------------------------------------------------- offline: answer, undo, answer, then sync
    ctx.set_offline(True)
    ko = current_ko(page)
    type_and_check(page, ko)
    page.click("#good")
    page.wait_for_selector("#typed")
    page.click("#undo")
    page.wait_for_selector("#typed")
    check(current_ko(page) == ko, "undo works while offline")
    page.wait_for_function("document.getElementById('banner').textContent.includes(\"Can't reach\")")
    check("to sync" in page.inner_text("#c-sync"), "offline answers show as waiting to sync: " + page.inner_text("#c-sync"))
    type_and_check(page, ko)
    page.click("#good")
    page.wait_for_selector("#typed")
    ko2 = current_ko(page)
    type_and_check(page, ko2)
    page.click("#good")
    n_before = len(posts)
    stored = page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).events.map(e => e.kind || 'review')")
    check(stored == ["review", "undo", "review", "review"], f"pending queue holds review, undo, review, review while offline {stored}")
    ctx.set_offline(False)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    settle(page)
    sent = [e.get("kind", "review") for p in posts[n_before:] for e in p["events"]]
    check(sent == ["review", "undo", "review", "review"], f"offline queue flushed in order after reconnect {sent}")
    due = {c["id"] for c in batch()["cards"] if c["kind"] == "spelling" and not c["isNew"]}
    check(KO_ID(ko) not in due and KO_ID(ko2) not in due, "server: the two cards answered offline are no longer due; the undone one stays consistent")
    check(page.is_hidden("#banner"), "the offline banner goes away after syncing")

    # ---------------------------------------------------------------- listening: autoplay once, replay before and after the answer
    page.evaluate("window.__plays.length = 0")  # the listening card may already have played while the undo test ran
    if page.query_selector("#typed"):  # the third review card (if still queued)
        type_and_check(page, current_ko(page))
        page.click("#good")
    page.wait_for_selector("#play", timeout=15000)
    page.wait_for_function("window.__plays.length >= 1")
    page.wait_for_timeout(500)
    check(page.evaluate("window.__plays.length") == 1, "listening card autoplays exactly once on open")
    check(page.is_visible("#show") and page.locator("#ans-ko").count() == 0, "answer is hidden before Show answer")
    page.click("#play")
    check(page.evaluate("window.__plays.length") == 2, "replay works before Show answer")
    page.click("#show")
    page.wait_for_selector("#ans-ko")
    check(page.evaluate("getComputedStyle(document.querySelector('#ans-ko')).wordBreak") == "keep-all" and page.evaluate("parseFloat(getComputedStyle(document.querySelector('#ans-ko')).lineHeight) / parseFloat(getComputedStyle(document.querySelector('#ans-ko')).fontSize)") >= 1.5, "answer sentence keeps words whole with roomy lines")
    check("문장" in page.inner_text("#ans-ko") and "sentence" in page.inner_text("#ans-en") and "어원" in page.inner_text("#origin"), "Show answer reveals Korean, English and the origin")
    page.click("#play")
    check(page.evaluate("window.__plays.length") == 3, "replay works after Show answer")
    page.click("#slow")
    page.click("#play")
    rate = page.evaluate("window.__plays[window.__plays.length - 1].rate")
    check(abs(rate - 0.7) < 1e-6, f"slow replay uses the slow rate (0.7), got {rate}")
    page.click("#slow")

    # ---------------------------------------------------------------- bad sentence
    word = page.inner_text("#ans-word").split("·")[0].strip()
    pool = lambda: {w["lemma"]: w["valid"] for w in admin("/admin/pool")["words"]}
    before = pool()[word]
    n_plays = page.evaluate("window.__plays.length")
    page.click("#bad")
    page.wait_for_function(f"window.__plays.length === {n_plays + 1} || !document.getElementById('play')", timeout=15000)
    for _ in range(40):
        if pool()[word] == before - 1:
            break
        time.sleep(0.25)
    check(pool()[word] == before - 1, f"bad sentence removed from the pool ({before} -> {pool()[word]})")
    page.wait_for_selector("#play, #typed")
    check(page.query_selector("#ans-ko") is None, "next card is shown after a bad sentence")
    if page.query_selector("#play"):
        page.wait_for_timeout(400)
        check(page.evaluate("window.__plays.length") == n_plays + 1, "next listening card autoplays once")
        page.keyboard.press("2")  # before Show answer
        page.wait_for_function("document.getElementById('play') === null || document.getElementById('show') !== null && document.getElementById('ans-ko') === null", timeout=15000)
        check(page.query_selector("#ans-ko") is None, "hotkey 2 (Good) rates a listening card before the answer is shown")
    settle(page)

    # ---------------------------------------------------------------- suspend and I know this word
    vocab_before = len(vocab_calls())
    page.wait_for_selector("#play, #typed, #extra, #refresh", timeout=15000)
    for _ in range(12):
        if page.query_selector("#play") or page.query_selector("#typed"):
            break
        page.wait_for_timeout(300)
    lemma = None
    if page.query_selector("#play"):
        page.click("#show")
        lemma = page.inner_text("#ans-word").split("·")[0].strip()
    elif page.query_selector("#typed"):
        lemma = current_ko(page)
    page.click("#suspend")
    page.click("#confirm-ok")
    for _ in range(40):
        calls = [c for c in vocab_calls()[vocab_before:] if c["method"] == "PUT" and c["path"] == f"/words/{lemma}"]
        if calls:
            break
        time.sleep(0.25)
    check(bool(calls) and calls[-1]["body"]["status"] == "ignored", f"suspend writes ignored to the FAKE vocab API for {lemma} {calls}")
    page.wait_for_selector("#play, #typed, #extra, #refresh", timeout=15000)

    # a spelling card for "I know this word"
    for _ in range(20):
        if page.query_selector("#typed"):
            break
        if page.query_selector("#show"):
            page.click("#show")
            page.click("#good")
        page.wait_for_timeout(300)
    if page.query_selector("#typed"):
        lemma = current_ko(page)
        vocab_before = len(vocab_calls())
        page.click("#know")
        page.click("#confirm-ok")
        for _ in range(40):
            calls = [c for c in vocab_calls()[vocab_before:] if c["method"] == "PUT" and c["path"] == f"/words/{lemma}"]
            if calls:
                break
            time.sleep(0.25)
        check(bool(calls) and calls[-1]["body"]["status"] == "known", f"I know this word writes known to the FAKE vocab API for {lemma} {calls}")
    else:
        check(False, "no spelling card available to test I know this word")
    settle(page)

    # ---------------------------------------------------------------- extra new cards
    reached_end = drain(page)
    check(reached_end and page.is_visible("#extra"), "session ends with the study-more button")
    check("3" in page.inner_text("#extra"), "button names the extra step: " + page.inner_text("#extra"))
    settle(page)
    extra_before = batch()["counts"]["extra_new_today"]
    page.click("#extra")
    page.wait_for_selector("#typed", timeout=15000)
    counts = batch()["counts"]
    check(counts["extra_new_today"] == extra_before + 3, f"extra new cards raised today's limit {counts}")
    check(int(page.inner_text("#c-new")) >= 1, "extra new cards were loaded into the session: new=" + page.inner_text("#c-new"))
    page.screenshot(path="/tmp/malmun-review.png")

    # ---------------------------------------------------------------- stats
    page.goto(base + "#stats")
    page.wait_for_selector("#tiles")
    check(page.locator("#tiles .tile").count() == 6 and page.locator("#bars div").count() == 30, "stats page shows tiles and 30 day bars")
    check("null" not in page.inner_text("#screen-stats") and "undefined" not in page.inner_text("#screen-stats"), "stats page shows no null/undefined")
    check(page.locator("#retention .tile").count() == 2 and "Spelling" in page.inner_text("#ret-spelling") and "Listening" in page.inner_text("#ret-listening"),
          "stats page shows retention for spelling and listening")
    check(page.locator("#most-again li").count() + page.locator("#screen-stats p.muted").count() >= 1, "stats page lists the most-Again words (or says there are none)")
    check(page.locator("#bars-axis").count() == 1, "stats graph has its axis labels")
    hs = page.eval_on_selector_all("#bars div", "els => els.map(e => e.getBoundingClientRect().height)")
    check(max(hs) > 20, f"today's bar is drawn tall (heights {hs[-3:]})")
    os.makedirs(os.path.expanduser("~/.tmp/malmun-shots"), exist_ok=True)
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/stats-web.png"), full_page=True)
    # The same page with Again answers and review-card answers (the fixture has none so early): /stats answered by a route.
    real = admin("/stats")
    days = [dict(d, reviews=(i * 7) % 23, again=(i * 3) % 5 if (i * 7) % 23 >= 5 else 0) for i, d in enumerate(real["reviews_per_day"])]
    fake = dict(real, reviews_per_day=days,
                retention={"spelling": {"reviews": 40, "good": 35, "rate": 0.875}, "listening": {"reviews": 12, "good": 9, "rate": 0.75}},
                most_again=[{"lemma": "선택하다", "english": "to choose, select", "again": 6, "spelling": 4, "listening": 2},
                            {"lemma": "사과", "english": "apple", "again": 3, "spelling": 0, "listening": 3}])
    page.route("**/stats", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(fake),
                                                 headers={"Access-Control-Allow-Origin": "*"}))
    page.goto(base + "#home"); page.goto(base + "#stats")
    page.wait_for_selector("#most-again li")
    check(page.inner_text("#ret-spelling").startswith("88%") and "35 of 40" in page.inner_text("#ret-spelling") and page.inner_text("#ret-listening").startswith("75%"),
          "retention tiles show the rounded rate and good of reviews")
    check(page.locator("#most-again li").count() == 2 and "선택하다" in page.inner_text("#most-again li >> nth=0") and "6×" in page.inner_text("#most-again li >> nth=0"),
          "most-Again list shows the words in order with their counts")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/stats-web-data.png"), full_page=True)
    page.unroute("**/stats")
    test_stats_sections(page, base, real)

    # ---------------------------------------------------------------- settings persist
    page.goto(base + "#settings")
    page.wait_for_selector("#set-new_per_day")
    check(page.input_value("#set-new_per_day") == "3" and page.input_value("#set-learning_steps") == "1m, 10m" and page.input_value("#set-slow_replay_rate") == "0.7", "settings show the server values")
    check(page.is_checked("#set-partial_hints"), "settings show the partial-syllable hints switch (on by default)")
    page.fill("#set-new_per_day", "5")
    page.fill("#set-known_threshold", "30")
    page.click("#settings-save")
    page.wait_for_function("document.getElementById('settings-msg').textContent === 'Saved.'")
    page.reload()
    page.wait_for_selector("#set-new_per_day")
    check(page.input_value("#set-new_per_day") == "5" and page.input_value("#set-known_threshold") == "30", "settings persist after a reload")
    saved = admin("/settings")["settings"]
    check(saved["new_per_day"] == 5 and saved["known_threshold"] == 30, "server holds the saved settings")
    page.fill("#set-new_per_day", "-4")
    page.click("#settings-save")
    page.wait_for_function("document.getElementById('settings-msg').textContent.length > 0 && document.getElementById('settings-msg').textContent !== 'Saved.'")
    check(True, "an invalid setting shows the server's message: " + page.inner_text("#settings-msg"))

    # ---------------------------------------------------------------- devices
    page.goto(base + "#devices")
    page.wait_for_selector("#dev-create")
    page.click("#dev-create")
    page.wait_for_selector("#dev-token")
    tok = page.inner_text("#dev-token")
    link = page.inner_text("#dev-link")
    check(tok.startswith("mlm_") and link.startswith("korean-srs://pair?token=") and "api=" in link, "pairing shows a token and a korean-srs://pair link")
    page.wait_for_function("document.querySelectorAll('#dev-list li').length >= 1")
    page.click("#dev-list .revoke")
    page.wait_for_function("document.getElementById('dev-list').textContent.includes('(revoked)')")
    try:
        get_json(info["api"] + "/stats", tok)
        revoked = False
    except Exception:
        revoked = True
    check(revoked, "a revoked device token is refused by the server")

    # ---------------------------------------------------------------- home: choose what to study (Mixed / Spelling / Listening)
    page.goto(base)
    page.wait_for_selector("#home-modes .mode-row")
    page.wait_for_function("!document.getElementById('screen-home').textContent.includes('Loading')", timeout=15000)
    check(page.is_hidden("#screen-review") and page.is_hidden("#back") and page.locator("#home-modes .mode-row").count() == 3, "home is the start page: three ways to study, no back link")
    check(page.locator('#screen-home a[href="#stats"]').count() == 1 and page.locator('#screen-home a[href="#settings"]').count() == 1, "home links to Stats and Options")
    ov = admin("/overview")
    shown = page.eval_on_selector_all("#home-modes .mode-row", "es => es.map(e => [e.dataset.mode, ...[...e.querySelectorAll('.mr-counts b')].map(b => +b.textContent)])")
    want = [[k, ov["modes"][k]["new"], ov["modes"][k]["learning"], ov["modes"][k]["review"]] for k in ("all", "spelling", "listening")]
    check(shown == want, f"home counts are the server's overview {shown} vs {want}")
    if os.environ.get("SHOTS"): page.screenshot(path=os.environ["SHOTS"] + "/home.png")
    plays_before = page.evaluate("window.__plays ? window.__plays.length : 0")
    page.wait_for_timeout(300)
    check(page.evaluate("window.__plays ? window.__plays.length : 0") == plays_before, "nothing plays behind the home screen")
    batches = []
    page.on("request", lambda r: batches.append(r.url) if "/sync/batch" in r.url else None)
    page.click('#home-modes [data-mode="listening"]')
    page.wait_for_function("location.hash === '#review'")
    page.wait_for_function("!document.querySelector('#card').textContent.includes('Loading')", timeout=15000)
    check(any("kind=listening" in u for u in batches), f"choosing Listening asks the server for listening cards only {batches}")
    check(page.locator("#typed").count() == 0 and page.is_visible("#back"), "Listening shows no spelling card, and a back link")
    page.click("#back")
    page.wait_for_selector("#home-modes .mode-row")
    check(page.is_hidden("#screen-review"), "the back link returns home")
    page.click('#home-modes [data-mode="spelling"]')
    page.wait_for_function("!document.querySelector('#card').textContent.includes('Loading')", timeout=15000)
    check(any("kind=spelling" in u for u in batches), "choosing Spelling asks the server for spelling cards only")
    check(page.locator("#play").count() == 0, "Spelling never shows a listening card")
    page.goto(base)
    page.wait_for_selector("#home-modes .mode-row.last")
    check(page.get_attribute("#home-modes .mode-row.last", "data-mode") == "spelling", "the last way of studying is marked on home after a reload")
    page.click('#home-modes [data-mode="all"]')
    page.wait_for_function("!document.querySelector('#card').textContent.includes('Loading')", timeout=15000)

    # ---------------------------------------------------------------- unreachable server with saved cards
    page.goto(base + "#review")
    page.wait_for_selector("#c-sync")
    ctx.route("**/sync/**", lambda r: r.abort())
    page.wait_for_selector("#typed")
    type_and_check(page, current_ko(page))
    page.click("#good")
    page.wait_for_function("document.getElementById('banner').textContent.includes(\"Can't reach\")", timeout=15000)
    check(True, "unreachable server shows the banner")
    ctx.close()

    test_word_popup(browser, base, info, admin, errors)
    test_words_page(browser, base, info, admin, errors)
    test_failure_reasons(browser, base, info, errors)
    test_listening_rotation(browser, base, info, errors)
    test_ask_ai(browser, base, info, admin, errors)
    test_ask_ai_saved_sentence(browser, base, info, admin, errors)
    test_design_shots(browser, base, info, admin, errors)
    test_senses(browser, base, info, admin, errors)
    test_word_delete(browser, base, info, admin, errors)
    test_spelling_off(browser, base, info, errors)
    test_hide_answer_spelling(browser, base, info, errors)
    test_extra_menu_and_banner(browser, base, info, errors)
    test_split_fix(browser, base, info, errors)
    test_priority(browser, base, info, admin, errors)
    test_wordsheet(browser, base, info, admin, errors)

    # ---------------------------------------------------------------- gate: signed out, 403
    ctx = new_context(browser, base, info, user=None)
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#signin", state="visible", timeout=15000)
    check(page.is_visible("#gate") and page.is_hidden("#app"), "signed-out gate shows the sign-in button")
    ctx.close()
    ctx = new_context(browser, base, info)
    ctx.route("**/sync/batch**", lambda r: r.fulfill(status=403, content_type="application/json", body='{"error":"not allowed"}'))
    page = open_app(ctx, base, errors)
    page.wait_for_function("document.getElementById('gate-title').textContent === 'Not allowed'", timeout=15000)
    check(page.is_visible("#gate-signout"), "a 403 shows the not-allowed gate with sign out")
    ctx.close()

    # ---------------------------------------------------------------- service worker
    ctx = new_context(browser, base, info, sw="allow")
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#typed, #extra, #refresh, #show", timeout=20000)
    page.evaluate("navigator.serviceWorker.ready")
    cached = page.evaluate("(async () => { const names = await caches.keys(); const c = await caches.open('korean-srs-shell-v1'); return [names, (await c.keys()).map(r => new URL(r.url).pathname)]; })()")
    check("korean-srs-shell-v1" in cached[0] and "/korean-srs/index.html" in cached[1], f"service worker caches the app shell {cached[0]}")
    ctx.close()

    bad = [e for e in errors if "Failed to load resource" not in e and "net::ERR" not in e]
    check(not bad, f"no page errors {bad[:3]}")


def fake_stats(real, since):
    """A full /stats body with a year of reviews, built for the layout and filter checks (never sent anywhere)."""
    import datetime
    today = datetime.date.fromisoformat(real["today"]["day"])
    def kind(i, mul):
        n = (i * 7 + mul) % 19
        g = lambda x: [max(0, x - (1 if x % 4 == 0 else 0)), 1 if x % 4 == 0 else 0]
        return {"learning": g(n // 4), "young": g(n // 2), "mature": g(n // 4), "relearning": g(n // 8),
                "ms": n * 6000 if since else 0, "timed": n if since else 0, "added": 2 if i % 5 == 0 else 0}
    daily = [{"day": (today - datetime.timedelta(days=i)).isoformat(), "spelling": kind(i, 3), "listening": kind(i, 8)} for i in range(330, -1, -1) if i % 9 != 4]
    zero = {"young": [0, 0], "mature": [0, 0]}
    win = {"young": [30, 4], "mature": [22, 2]}
    ed = [1, 2, 3, 4, 5, 6, 7, 8, 11, 15, 22, 31, 61, 91, 181, 366]
    hist = lambda n, seed: [(i * seed + 3) % 17 for i in range(n)]
    both = lambda f: {"spelling": f(1), "listening": f(2)}
    fut = lambda m: [((i * 5 + m) % 13) + (30 if i == 0 else 0) for i in range(366)]
    return dict(real, tz="Australia/Brisbane", day_start_hour=4, time_recorded_since=since,
        today={"day": today.isoformat(), **both(lambda m: {"cards": 9 * m, "reviews": 12 * m, "again": 2 * m, "ms": 90000 * m if since else 0, "timed": 12 * m if since else 0, "learning": 5 * m, "young": 4 * m, "mature": 2 * m, "relearning": m})},
        daily=daily, true_retention={k: {w: win if w != "today" else zero for w in ("today", "yesterday", "week", "month", "year", "all")} for k in ("spelling", "listening")},
        future_due={"days": 366, **both(fut)},
        card_counts=both(lambda m: {"new": 12 * m, "learning": 3 * m, "relearning": m, "young": 20 * m, "mature": 9 * m, "suspended": m}),
        intervals={"edges": ed, **both(lambda m: hist(16, m + 2))},
        memory={"difficulty": {"edges": list(range(1, 11)), **both(lambda m: hist(10, m + 4))}, "stability": {"edges": ed, **both(lambda m: hist(16, m + 5))},
                "retrievability": {"edges": list(range(0, 101, 10)), **both(lambda m: hist(10, m + 6))},
                "avg": both(lambda m: {"n": 30 * m, "difficulty": 4.5 + m, "stability": 12.3 * m, "retrievability": 88.0 - m})},
        hourly=both(lambda m: {"reviews": [(h * m) % 11 + (8 if 7 <= h <= 22 else 0) for h in range(24)], "good": [((h * m) % 11 + (8 if 7 <= h <= 22 else 0)) * 4 // 5 for h in range(24)]}),
        agg={"cached": True})


def test_stats_sections(page, base, real):
    shots = os.path.expanduser("~/.tmp/malmun-shots")
    fake = fake_stats(real, since=int(time.time() * 1000) - 20 * 86400000)
    page.route("**/stats", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(fake), headers={"Access-Control-Allow-Origin": "*"}))
    n_calls = []
    page.on("request", lambda r: n_calls.append(1) if r.url.endswith("/stats") else None)
    page.goto(base + "#home"); page.goto(base + "#stats")
    page.wait_for_selector("#st-calendar svg")
    for sec in ("today", "future", "calendar", "reviews", "counts", "intervals", "memory", "hourly", "buttons", "added", "retention"):
        check(page.locator(f"#st-{sec}").count() == 1, f"stats section {sec} renders")
    check(page.locator("#tiles .tile").count() == 6 and page.locator("#bars div").count() == 30 and page.locator("#retention .tile").count() >= 2
          and page.locator("#most-again").count() + page.locator("#screen-stats p.muted").count() >= 1, "old stats ids are still there")
    check(page.locator("#st-heat rect").count() > 300, f"heatmap has day cells ({page.locator('#st-heat rect').count()})")
    check(page.locator("#st-donut, .st-donut").count() == 1 and "Mature" in page.inner_text("#st-counts"), "card counts donut and numbers")
    body = page.inner_text("#screen-stats")
    check("null" not in body and "undefined" not in body and "NaN" not in body, "stats screen shows no null/undefined/NaN")
    # filter: Both adds the kinds, Spelling shows only its own
    both_new = page.inner_text("#st-counts .st-numbers li:first-child")
    page.click('#st-filter [data-val="spelling"]')
    sp_new = page.inner_text("#st-counts .st-numbers li:first-child")
    check(both_new.split()[-1] == "36" and sp_new.split()[-1] == "12", f"filter switches card counts both={both_new!r} spelling={sp_new!r}")
    check(len(n_calls) == 1, f"changing the filter does not refetch ({len(n_calls)} calls)")
    check(page.get_attribute('#st-filter [data-val="spelling"]', "aria-pressed") == "true", "filter chip shows it is selected")
    page.click('#st-filter [data-val="both"]')
    # range chips change the Future due bars
    f1 = page.locator("#st-future svg rect").count()
    page.click('#st-range [data-val="1y"]')
    f2 = page.locator("#st-future svg rect").count()
    check(f2 > f1 * 3, f"future due range 1y draws more bars than 1m ({f1} -> {f2})")
    check(page.get_attribute('#st-range [data-val="1y"]', "aria-pressed") == "true", "range chip selected")
    # count / time toggle
    check("reviews in 30 days" in page.inner_text("#st-reviews-sum"), "reviews summary in count mode")
    page.click('#st-mode [data-val="time"]')
    check(" per card" in page.inner_text("#st-reviews-sum"), "time mode shows time per card")
    page.click('#st-mode [data-val="count"]')
    # shots at phone width, dark and light
    for scheme in ("dark", "light"):
        page.emulate_media(color_scheme=scheme)
        page.wait_for_timeout(150)
        page.screenshot(path=f"{shots}/stats-web-{scheme}-top.png")
        page.set_viewport_size({"width": 420, "height": 4200})  # the page scrolls inside, so a tall viewport shows everything
        page.wait_for_timeout(150)
        page.screenshot(path=f"{shots}/stats-web-{scheme}-full.png")
        page.set_viewport_size({"width": 420, "height": 800})
    sw = page.evaluate("[document.querySelector('#screen-stats').scrollWidth, document.querySelector('#screen-stats').clientWidth]")
    check(sw[0] <= sw[1] + 1, f"stats screen does not scroll sideways {sw}")
    # time not recorded: before any, and recorded only recently
    for since, expect in ((None, "Not recorded yet"), (int(time.time() * 1000) - 3 * 86400000, "Not recorded before")):
        fk = fake_stats(real, since=since)
        page.unroute("**/stats")
        page.route("**/stats", (lambda body: lambda r: r.fulfill(status=200, content_type="application/json", body=body, headers={"Access-Control-Allow-Origin": "*"}))(json.dumps(fk)))
        page.goto(base + "#home"); page.goto(base + "#stats")
        page.wait_for_selector("#st-reviews")
        if since is None:
            check(page.is_disabled('#st-mode [data-val="time"]'), "time toggle is disabled when time was never recorded")
        else:
            page.click('#st-mode [data-val="time"]')
        check(expect in page.inner_text("#st-reviews"), f"reviews shows {expect!r}")
    page.emulate_media(color_scheme="no-preference")
    page.unroute("**/stats")


def fake_word(lemma, english, cards=(), servable=3, issue=None, pos=None, eta=None, eta_day=None, state="active", reason=None):
    return {"lemma": lemma, "english": english, "in_malmun": state is not None, "vocab_status": "learning", "state": state, "reason": reason, "priority": 0,
            "cards": [{"kind": k, "state": st, "due": due, "reps": 1, "lapses": 0} for k, st, due in cards],
            "sentences": {"servable": servable, "with_audio": servable, "without_audio": 0, "bad": 0}, "issue": issue,
            "queue_position": pos, "eta_day": eta_day, "eta_days": eta}


def test_words_page(browser, base, info, admin, errors):
    """The Words page: groups, rows, offline copy (answered by routes), then move to front / suspend / unsuspend against the local Worker."""
    shots = os.path.expanduser("~/.agents/tasks/malmun-delete-words/shots")
    os.makedirs(shots, exist_ok=True)
    now = int(time.time() * 1000)
    fake = {"now": now, "day": "2026-12-24", "new_per_day": 10, "new_limit": 10, "new_left": 4,
            "counts": {"studying": 2, "next": 4, "creating": 1, "waiting": 2, "problems": 3, "learning_in_vocab": 11},
            "studying": [fake_word("삽", "shovel", [("spelling", 2, now + 3 * 86400e3), ("listening", 1, now - 1000)], servable=14),
                         fake_word("파다", "to dig", [("spelling", 3, now + 20 * 60e3), ("listening", 0, None)], servable=2, issue="few_sentences")],
            "next": [fake_word("고르다", "to choose, pick", [("spelling", 0, None), ("listening", 0, None)], pos=1, eta=0, eta_day="2026-12-24"),
                     fake_word("사과", "apple", [("spelling", 0, None), ("listening", 0, None)], pos=9, eta=1, eta_day="2026-12-25"),
                     fake_word("사과#kr1.1", "apology", [("spelling", 0, None), ("listening", 0, None)], pos=10, eta=1, eta_day="2026-12-25"),
                     fake_word("자체 휴강", "class cancelled by the school", [("spelling", 0, None), ("listening", 0, None)], pos=11, eta=1, eta_day="2026-12-25")],
            "waiting": [fake_word("배", "pear", [("spelling", 0, None), ("listening", 0, None)], servable=0, issue="no_sentences", pos=14, eta=3, eta_day="2026-12-27"),
                        fake_word("달", "", state=None, servable=0, issue="no_cards")],
            "problems": [fake_word("별", "star", [("spelling", 0, None), ("listening", 0, None)], servable=0, issue="sentences_failed", pos=15, eta=3, eta_day="2026-12-27"),
                         fake_word("책상", "desk", [("spelling", 0, None), ("listening", 0, None)], servable=1, issue="few_sentences", pos=16, eta=3, eta_day="2026-12-27"),
                         fake_word("의자", "chair", [("spelling", 2, now + 86400e3), ("listening", 2, now + 86400e3)], state="suspended", reason="ignored", issue="suspended")]}
    # 사과 spreads over two senses; 사과#kr1.1 is a separate meaning of it (a variant) with a gloss to search for
    for w in fake["next"]:
        if w["lemma"] == "사과":
            w["senses"] = {"items": [{"gloss": "apple", "n": 3, "audio": 3, "share": 92}, {"gloss": "apology", "n": 1, "audio": 1, "share": 8}, {"gloss": "old sense", "n": 0, "audio": 0}], "unassigned": {"n": 2, "audio": 2}}
        if w["lemma"] == "사과#kr1.1":
            w["base"] = "사과"; w["sense_gloss"] = "to say sorry"
    for w in fake["waiting"]:
        if w["lemma"] == "배": w["segment"] = "creating"  # the Worker sends segment; a running run is writing its sentences
    NROWS = sum(len(fake[g]) for g in ("studying", "next", "waiting", "problems"))
    cors = {"Access-Control-Allow-Origin": "*"}
    run = {"id": "r1", "source": "cloud", "state": "running", "started_at": now - 95_000, "updated_at": now - 3000, "finished_at": None, "planned": 5, "done": 2,
           "run_url": "https://github.com/alexknight0/korean-srs/actions/runs/1", "error": None}
    fake["sync"] = {"run": run, "running": True, "can_dispatch": True}
    gens = {"배": {"stage": "sentences", "n": 8, "total": 15, "reason": None}, "달": {"stage": "queued", "n": None, "total": None, "reason": None},
            "별": {"stage": "failed", "n": None, "total": None, "reason": "Kiwi never reads the word"}, "삽": {"stage": "audio", "n": 12, "total": 15, "reason": None},
            "파다": {"stage": "uploading", "n": None, "total": None, "reason": None}, "고르다": {"stage": "done", "n": None, "total": None, "reason": None}}
    for g in ("studying", "next", "waiting", "problems"):
        for w in fake[g]: w["gen"] = gens.get(w["lemma"])
    for label, vp, scheme in (("phone", {"width": 390, "height": 844}, "dark"), ("desktop", {"width": 1280, "height": 800}, "dark"), ("phone-light", {"width": 390, "height": 844}, "light")):
        ctx = new_context(browser, base, info, viewport=vp)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        page.goto(base + "#home")
        page.wait_for_selector("#home-modes .mode-row")
        check(page.locator('#screen-home a[href="#words"]').count() == 1, f"home links to Words ({label})")
        page.route("**/words", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(fake), headers=cors))
        page.click('#screen-home a[href="#words"]')
        try: page.wait_for_selector("#words-list .word-row", timeout=8000)
        except Exception: print(page.inner_text("#screen-words"), page.url, errors); raise
        check(page.locator("#words-list .word-row").count() == NROWS and page.locator("#screen-words h3").count() == 0, f"one flat list with every word ({NROWS}), no group sections")
        check("11 learning" in page.inner_text("#words-summary") and "4 new cards left" in page.inner_text("#words-summary"), "Words summary line")
        # the summary: donut slices = legend = chips = the rows' segments (learning 2, next 4, waiting 2, problems 2, suspended 1)
        seg_n = {"learning": 2, "review": 0, "next": 4, "creating": 1, "waiting": 1, "problems": 2, "suspended": 1}
        slices = {e["seg"]: int(e["n"]) for e in page.eval_on_selector_all("#words-donut .words-slice", "es => es.map(e => ({seg: e.dataset.seg, n: e.dataset.n}))")}
        legend = {e["seg"]: int(e["n"]) for e in page.eval_on_selector_all(".words-legend-item", "es => es.map(e => ({seg: e.dataset.seg, n: e.querySelector('.words-legend-n').textContent}))")}
        chips_n = {e["seg"]: int(e["n"]) for e in page.eval_on_selector_all(".words-chip", "es => es.map(e => ({seg: e.dataset.seg, n: e.querySelector('b').textContent.trim()}))")}
        check(slices == {k: v for k, v in seg_n.items() if v} and legend == seg_n and chips_n == {"all": NROWS, **seg_n}, f"donut slices, legend and chips match the fixture {slices} {legend} {chips_n}")
        check(page.text_content("#words-donut .words-donut-n") == str(NROWS), "the donut centre shows the total")
        check([e.strip() for e in page.eval_on_selector_all(".words-chip", "es => es.map(e => e.firstChild.textContent)")] == ["All", "Learning", "Review", "New (cards created)", "New (cards under creation)", "New (cards not created)", "Problems", "Suspended"], "filter chips")
        dots = page.eval_on_selector_all(".word-row .word-dot", "es => es.map(e => getComputedStyle(e).backgroundColor)")
        check(len(set(dots)) >= 5, f"segment dots have their own colours {set(dots)}")
        # tapping a slice filters the list; tapping it again clears the filter
        lemmas = lambda: sorted(page.eval_on_selector_all("#words-list .word-row", "es => es.map(e => e.dataset.lemma)"))
        new_shots = os.path.expanduser("~/.tmp/malmun-shots"); os.makedirs(new_shots, exist_ok=True)
        page.screenshot(path=f"{new_shots}/words-new-web-{label}.png")
        page.click('#words-donut .words-slice[data-seg="waiting"]')
        page.screenshot(path=f"{shots}/words-condensed-web-{label}-filtered.png")
        check(lemmas() == ["달"] and page.get_attribute('.words-legend-item[data-seg="waiting"]', "aria-pressed") == "true", f"a slice filters to its group {lemmas()}")
        page.click('#words-donut .words-slice[data-seg="waiting"]')
        check(len(lemmas()) == NROWS, "tapping the slice again clears the filter")
        page.click('.words-legend-item[data-seg="suspended"]')
        check(lemmas() == ["의자"], "a legend entry filters too")
        page.click('.words-chip[data-seg="waiting"]')
        check(lemmas() == ["달"], "the New (cards not created) chip lists learning words with no cards yet / waiting for sentences that no run is working on")
        page.click('.words-chip[data-seg="creating"]')
        check(lemmas() == ["배"], "the New (cards under creation) chip lists the word the running run is working on")
        page.click('.words-chip[data-seg="learning"]')
        check(lemmas() == sorted(["삽", "파다"]), "Learning chip lists the words with a learning or relearning card")
        page.click('.words-chip[data-seg="all"]')
        check(len(lemmas()) == NROWS, "All shows everything")
        # search: lemma, English, a variant's gloss, a sense gloss, a Korean phrase without its space; the chip is ignored; it says where the word is
        search = lambda q: (page.fill("#words-search", q), lemmas())[1]
        page.click('.words-chip[data-seg="problems"]')
        check(search("삽") == ["삽"], "search by Korean word (ignores the Problems chip)")
        check("Learning" in page.inner_text('.word-row[data-lemma="삽"] .word-where') and "S Review" in page.inner_text('.word-row[data-lemma="삽"] .word-where')
              and "due now" in page.inner_text('.word-row[data-lemma="삽"] .word-where'), f"a search result says where the word is: {page.inner_text('.word-row[data-lemma=삽] .word-where')!r}")
        page.fill("#words-search", "pear")
        page.screenshot(path=f"{shots}/words-condensed-web-{label}-search.png")
        check(search("pear") == ["배"] and "New (cards under creation)" in page.inner_text('.word-row[data-lemma="배"] .word-where') and "queue position 14" in page.inner_text('.word-row[data-lemma="배"] .word-where')
              and "Writing sentences 8/15" in page.inner_text('.word-row[data-lemma="배"] .word-where'), "search by English shows the queue position and generation stage")
        check(search("say sorry") == ["사과#kr1.1"], "search by a variant's gloss")
        check(set(search("apology")) == {"사과", "사과#kr1.1"}, "search by a sense gloss finds the base word and the variant")
        check(search("자체휴강") == ["자체 휴강"] and search("자체 휴강") == ["자체 휴강"], "a Korean phrase is found with or without its space")
        check(search("zzzz") == [] and "No word matches" in page.inner_text("#words-empty"), "no match says so")
        check("0 matches" in page.inner_text("#words-count"), "match count line")
        page.click("#words-search-clear")
        check(page.input_value("#words-search") == "" and lemmas() == sorted(["별", "책상"]), f"the clear button empties the box and the Problems chip applies again {lemmas()}")
        page.click('.words-chip[data-seg="all"]')
        check(len(lemmas()) == NROWS, "back to all words")
        check(page.is_hidden('.word-row[data-lemma="고르다"] .word-actions') and page.is_hidden('.word-row[data-lemma="삽"] .word-detail'), "details and actions are hidden until a row is tapped")
        row_text = page.inner_text('.word-row[data-lemma="삽"]')
        check("shovel" in row_text and "S Rev" in row_text and "L Lrn" in row_text and "now" in row_text and "sent." not in row_text, f"a row is one compact line with state badges: {row_text!r}")
        check(page.locator('.word-row[data-lemma="삽"] .word-badge.c-review').count() == 1 and page.locator('.word-row[data-lemma="삽"] .word-badge.c-learn').count() == 1, "badges use the card state colours")
        h_row = page.eval_on_selector('.word-row[data-lemma="삽"] .word-main', "e => e.getBoundingClientRect().height")
        check(h_row < 56, f"a collapsed row is compact ({h_row:.0f}px)")
        page.screenshot(path=f"{shots}/words-condensed-web-{label}-top.png")
        for e in page.query_selector_all("#words-list .word-main"): e.click()
        row = page.locator('.word-row[data-lemma="삽"]')
        txt = row.inner_text()
        check("shovel" in txt and "14 sent." in txt and "Review" in txt and "due in 3 d" in txt and "Learning" in txt and "due now" in txt, f"studying row shows sentences, card states and due: {txt!r}")
        check(row.locator('.word-card-chip[data-kind="spelling"] .c-review').count() == 1 and row.locator('.word-card-chip[data-kind="listening"] .c-learn').count() == 1, "card states use the Anki colours")
        check("Relearning" in page.inner_text('.word-row[data-lemma="파다"]') and "Only 2 sentences" in page.inner_text('.word-row[data-lemma="파다"]')
              and "due in 20 min" in page.inner_text('.word-row[data-lemma="파다"]'), "relearning card and few-sentences badge")
        check("#1 · about today" in page.inner_text('.word-row[data-lemma="고르다"]') and "#9 · about tomorrow" in page.inner_text('.word-row[data-lemma="사과"]')
              and "#14 · about Sun, 27 Dec" in page.inner_text('.word-row[data-lemma="배"]'), "up next rows show place and day")
        check("Not in Malmun yet" in page.inner_text('.word-row[data-lemma="달"]') and "Sentences failed" in page.inner_text('.word-row[data-lemma="별"]')
              and "Suspended (ignored)" in page.inner_text('.word-row[data-lemma="의자"]'), "waiting and problem rows show their issue")
        panel = page.inner_text("#words-run")
        check("Running" in panel and "Cloud" in panel and "2/5 words" in panel and page.get_attribute("#words-run .words-run-log", "href").endswith("/runs/1")
              and page.get_attribute("#words-run .words-run-log", "rel") == "noopener", f"run panel shows state, source, progress and the log link: {panel!r}")
        check(page.is_disabled("#words-run-now"), "Run now is disabled while a run is running")
        stages = {l: page.inner_text(f'.word-row[data-lemma="{l}"] .word-gen') for l in gens}
        check(stages == {"배": "Writing sentences 8/15", "달": "Queued", "별": "Failed: Kiwi never reads the word", "삽": "Making audio 12/15", "파다": "Uploading", "고르다": "Done"},
              f"stage lines {stages}")
        check(page.locator(".word-gen").count() == 6, "only words with a stage get a stage line")
        if label == "phone":
            page.screenshot(path=f"{shots}/words-run-web-dark.png")
        check(page.is_visible('.word-row[data-lemma="고르다"] .word-front') and page.is_visible('.word-row[data-lemma="고르다"] .word-suspend'), "tapping an up-next row shows Move to front and Suspend")
        check(page.locator('.word-row[data-lemma="삽"] .word-front').count() == 0 and page.is_visible('.word-row[data-lemma="삽"] .word-suspend'), "a started word has Suspend but no Move to front")
        check(page.is_visible('.word-row[data-lemma="의자"] .word-unsuspend') and page.locator('.word-row[data-lemma="의자"] .word-suspend').count() == 0, "a suspended word has Unsuspend")
        check(page.locator('.word-row[data-lemma="달"] button.word-front, .word-row[data-lemma="달"] button.word-suspend').count() == 0, "a word without cards has no actions")
        # B-extra: senses of a spread word and of a word with a separate meaning; a variant links to its base
        senses = page.inner_text('.word-row[data-lemma="사과"] .word-senses')
        check("apple: 3 sentences, 3 with audio" in senses and "apology: 1 sentence, 1 with audio" in senses and "unassigned" in senses and "separate: to say sorry" in senses, f"senses block of a word: {senses!r}")
        check("apple: 3 sentences, 3 with audio · 92% of use" in senses and "apology: 1 sentence, 1 with audio · 8% of use, no new sentences" in senses and "old sense: 0 sentences, 0 with audio" in senses and "old sense: 0 sentences, 0 with audio ·" not in senses,
              f"each sense shows its share beside its sentence count (none before it was estimated; under 10% says no new sentences): {senses!r}")
        page.locator('.word-row[data-lemma="사과"]').screenshot(path=f"{new_shots}/shares-web-{label}.png")
        check("separate meaning of 사과: to say sorry" in page.inner_text('.word-row[data-lemma="사과#kr1.1"] .word-sense') and page.locator('.word-row[data-lemma="달"] .word-senses').count() == 0, "a variant names its base, a plain word has no senses block")
        page.screenshot(path=f"{shots}/words-condensed-web-{label}-expanded.png")
        page.set_viewport_size({"width": vp["width"], "height": 1900})  # the page scrolls inside the window: make it tall to see all rows
        page.screenshot(path=f"{shots}/words-condensed-web-{label}-full.png")
        page.set_viewport_size(vp)
        if label == "phone":
            dims = page.evaluate("({sw: document.documentElement.scrollWidth, iw: innerWidth})")
            check(page.evaluate("document.getElementById('screen-words').scrollWidth <= innerWidth"), f"Words page does not scroll sideways {dims}")
            # offline: the last copy with a note
            page.route("**/words", lambda r: r.abort())
            page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row")
            page.click('#screen-home a[href="#words"]')
            page.wait_for_selector("#words-note")
            check("last copy" in page.inner_text("#words-note") and page.locator(".word-row").count() == NROWS, "offline shows the last copy with a note")
            page.screenshot(path=f"{shots}/words-web-offline.png")
        ctx.close()
    # polling while running, Run now when idle, old Worker without `sync`
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    calls = {"get": 0, "post": 0}
    mode = {"running": True, "old": False, "status": 200}
    def handle(r):
        if r.request.method == "POST":
            if not r.request.url.endswith("/sync/run"): return r.fallback()
            calls["post"] += 1
            return r.fulfill(status=mode["status"], content_type="application/json", body=json.dumps({"dispatched": True} if mode["status"] == 200 else {"error": "dispatch not configured"}), headers=cors)
        if r.request.method == "OPTIONS":
            return r.fulfill(status=204, headers={**cors, "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*"})
        calls["get"] += 1
        d = json.loads(json.dumps(fake))
        if mode["old"]:
            d.pop("sync")
            for g in ("studying", "next", "waiting", "problems"):
                for w in d[g]: w.pop("gen"); w.pop("senses", None)
        else:
            d["sync"]["running"] = mode["running"]; d["sync"]["run"]["state"] = "running" if mode["running"] else "done"
        r.fulfill(status=200, content_type="application/json", body=json.dumps(d), headers=cors)
    page.route("**/sync/run", handle)
    page.route("**/words", handle)
    page.goto(base + "#words")
    page.wait_for_selector("#words-run")
    first = calls["get"]
    page.wait_for_timeout(5000)
    check(calls["get"] == first, f"the Words page does not poll /words faster than every 10 s ({first} -> {calls['get']} after 5 s)")
    page.wait_for_timeout(6000)
    check(calls["get"] > first, f"the Words page re-fetches /words while a run is running ({first} -> {calls['get']})")
    mode["running"] = False
    page.wait_for_timeout(10800)
    check("Done" in page.inner_text("#words-run-state") and page.is_enabled("#words-run-now"), "when the run finishes the panel says Done and Run now is enabled")
    settled = calls["get"]
    page.wait_for_timeout(10800)
    check(calls["get"] == settled, "polling stops when no run is running")
    mode["status"] = 503
    page.click("#words-run-now")
    page.wait_for_function("document.getElementById('toast').textContent.includes('Not set up yet')")
    mode["status"] = 200
    page.click("#words-run-now")
    page.wait_for_function("document.getElementById('toast').textContent.includes('Started')")
    check(calls["post"] == 2, f"Run now posts /sync/run when idle {calls}")
    mode["running"] = True
    page.click("#words-run-now")
    page.wait_for_timeout(300)
    page.evaluate("location.hash = '#home'")
    page.wait_for_timeout(600)
    n = calls["get"]
    page.wait_for_timeout(10800)
    check(calls["get"] == n, "polling stops when leaving the Words page")
    mode["old"] = True
    page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row")
    page.evaluate("location.hash = '#words'")
    page.wait_for_selector(".word-row")
    check(page.locator("#words-run").count() == 0 and page.locator(".word-gen").count() == 0 and page.locator(".word-row").count() == NROWS, "a Worker without sync shows the old page")
    ctx.close()
    # offline with no saved copy
    ctx = new_context(browser, base, info)
    page = ctx.new_page()
    page.route("**/words", lambda r: r.abort())
    page.goto(base + "#words")
    page.wait_for_selector("#words-note")
    check("needs a connection" in page.inner_text("#words-note"), "offline without a copy says the list needs a connection")
    ctx.close()

    # ---- the real local Worker: suspend, unsuspend, move to front
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    posts, batches = [], []
    page.on("request", lambda r: (posts.append(r.method + " /" + urllib.parse.unquote(r.url.split("/", 3)[3])) if r.method == "POST" and "/words/" in r.url else None))
    page.on("request", lambda r: batches.append(r.url) if "/sync/batch" in r.url else None)
    page.goto(base + "#words")
    page.wait_for_selector(".word-row")
    real = admin("/words")
    check(page.locator(".word-row").count() == sum(len(real[k]) for k in ("studying", "next", "waiting", "problems")), "the page lists every word the server returns")
    victim = next(w for w in real["studying"] if w["state"] == "active")["lemma"]
    n = len(batches)
    page.click(f'.word-row[data-lemma="{victim}"] .word-main')
    page.click(f'.word-row[data-lemma="{victim}"] .word-suspend')
    page.wait_for_selector(f'.word-row[data-lemma="{victim}"][data-seg="suspended"]')
    check(f"POST /words/{victim}/suspend" in posts and "paused" in page.inner_text(f'.word-row[data-lemma="{victim}"]'), "Suspend marks the word suspended in the list")
    check(len(batches) > n, "the batch is refreshed after suspending")
    page.screenshot(path=f"{shots}/words-web-suspended.png")
    page.click(f'.word-row[data-lemma="{victim}"] .word-main')
    page.click(f'.word-row[data-lemma="{victim}"] .word-unsuspend')
    page.wait_for_selector(f'.word-row[data-lemma="{victim}"]:not([data-seg="suspended"])')
    check(f"POST /words/{victim}/unsuspend" in posts, "Unsuspend moves the word back")
    cand = next((w for k in ("next", "waiting", "problems") for w in real[k] if w["in_malmun"] and w["state"] != "suspended" and all(c["state"] == 0 for c in w["cards"]) and w["queue_position"]), None)
    check(cand is not None, "the local Worker has a word that can move to the front")
    if cand:
        lemma = cand["lemma"]
        n = len(batches)
        page.click(f'.word-row[data-lemma="{lemma}"] .word-main')
        page.click(f'.word-row[data-lemma="{lemma}"] .word-front')
        page.wait_for_selector(f'.word-row[data-lemma="{lemma}"]:not(.open)', timeout=15000)  # the list was drawn again
        page.wait_for_function("(l) => document.querySelector('.word-row[data-lemma=\"' + l + '\"] .word-eta')?.textContent.startsWith('#1 ')", arg=lemma, timeout=15000)
        check(f"POST /words/{lemma}/front" in posts and len(batches) > n, "Move to front posts and refreshes the batch")
        after = admin("/words")
        check(next(w for k in ("next", "waiting", "problems") for w in after[k] if w["lemma"] == lemma)["queue_position"] == 1, "the server now has it first in the queue")
    # actions need a connection
    page.click(f'.word-row[data-lemma="{victim}"] .word-main')
    page.route("**/words/**", lambda r: r.abort())
    page.click(f'.word-row[data-lemma="{victim}"] .word-suspend')
    page.wait_for_function("document.getElementById('toast').textContent.includes('online')", timeout=5000)
    check(True, "an action while offline says you need to be online")
    ctx.close()


POPUP_KO = "책을 고르다 달이 별 의자요"
POPUP_WORDS = {
    "책": {"en": "book", "hanja": [{"sp": "冊", "ch": [["冊", "책", "book"]]}], "state": "known",
           "meanings": [{"g": "book", "p": "n.", "d": ["A set of printed pages bound together.", "A volume of a work."], "h": "冊"}, {"g": "counter for volumes", "p": "n.", "d": ["Used when counting books."]}, {"g": "plain meaning", "p": "n."}]},
    "고르다": {"en": "to choose; to pick", "hanja": [], "state": "learning"},
    "달": {"en": "moon", "hanja": [], "state": "probable"},
    "별": {"en": "star", "hanja": [], "state": "unknown",
           "meanings": [{"g": f"meaning {i}", "p": "n.", "d": [f"definition {i}"]} for i in range(1, 9)]},
    "의자": {"en": "chair", "hanja": [{"sp": "椅子", "ch": [["椅", "의", "chair"], ["子", "자", "child; small thing"]]}], "state": "ignored"},
}


def popup_card(sid="sa1"):
    segs = []
    for lemma, surface in (("책", "책을"), ("고르다", "고르다"), ("달", "달이"), ("별", "별"), ("의자", "의자")):
        a = POPUP_KO.index(surface)
        segs.append([a, a + len(surface), lemma])
    step = lambda n: {"state": 2, "due": 0, "in": n, "stability": 1}
    return {"id": "고르다:listening", "kind": "listening", "lemma": "고르다", "state": 2, "due": 0, "stability": 5, "reps": 3, "lapses": 0, "isNew": False,
            "preview": {"again": step(60000), "good": step(86400000)},
            "prompt": {"sentenceId": sid, "audioUrl": "/audio/sa1", "ko": POPUP_KO, "en": "popup sentence", "lemma": "고르다", "word": "to choose", "origin": "고 (高): High\n르다 어원",
                       "segs": segs, "words": json.loads(json.dumps(POPUP_WORDS))}}


def popup_context(browser, base, info, viewport=None, touch=False, sid="sa1"):
    """A signed-in context whose /sync/batch holds one crafted listening card (fixed sentence, fixed word states)."""
    ctx = new_context(browser, base, info, viewport=viewport, touch=touch)

    def serve(route):
        res = route.fetch()
        data = res.json()
        data["cards"] = [popup_card(sid)]
        route.fulfill(status=200, content_type="application/json", body=json.dumps(data))

    ctx.route("**/sync/batch**", serve)
    return ctx


def word_box(page, lemma):
    return page.eval_on_selector(f'#ans-ko .w[data-lemma="{lemma}"]', "e => { const r = e.getBoundingClientRect(); return {l: r.left, r: r.right, t: r.top, b: r.bottom}; }")


FAILURE_CASES = [
    # (shot name, run error, the word's reason): every class of failure the tools / Worker classify (tools/failures.mjs)
    ("gemini-daily", "Gemini's free daily limit reached, resumes tomorrow", "Gemini's free daily limit reached, resumes tomorrow"),
    ("gemini-busy", "Gemini busy, will retry", "Gemini busy, will retry"),
    ("gemini-refused", "Gemini refused the request (location, key or bad request)", "Gemini refused the request (location, key or bad request)"),
    ("tts-quota", "Text-to-speech quota used up", "Text-to-speech quota used up"),
    ("tts-auth", "Text-to-speech sign-in failed", "Text-to-speech sign-in failed"),
    ("cloudflare-db", "Cloudflare database daily limit reached", "Cloudflare database daily limit reached"),
    ("server-unreachable", "Malmun's server unreachable", "Malmun's server unreachable"),
    ("kiwi", "Kiwi couldn't check the sentences", "Kiwi couldn't check the sentences"),
    ("github", "GitHub run failed or was cancelled: see log", None),
    ("stale", "Run stopped reporting (no progress for 20 min)", None),
]


def test_failure_reasons(browser, base, info, errors):
    """Failure reasons on the Words page: the run panel and each affected word say why in plain English (answered by routes, one case at
    a time), and when GET /words itself fails because Cloudflare's daily database limit is reached the page says so, with the reset time
    and the last copy (and its Log link). Screenshots: ~/.tmp/malmun-shots/failure-web-*.png."""
    shots = os.path.expanduser("~/.tmp/malmun-shots")
    os.makedirs(shots, exist_ok=True)
    now = int(time.time() * 1000)
    url = "https://github.com/alexknight0/korean-srs/actions/runs/77"
    cors = {"Access-Control-Allow-Origin": "*"}

    def page_data(error, reason):
        fake = {"now": now, "day": "2026-12-24", "new_per_day": 10, "new_limit": 10, "new_left": 4,
                "counts": {"studying": 1, "next": 1, "creating": 0, "waiting": 2, "problems": 0, "learning_in_vocab": 4},
                "studying": [fake_word("삽", "shovel", [("spelling", 2, now + 3 * 86400e3), ("listening", 1, now - 1000)], servable=14)],
                "next": [fake_word("고르다", "to choose, pick", [("spelling", 0, None), ("listening", 0, None)], pos=1, eta=0, eta_day="2026-12-24")],
                "waiting": [fake_word("배", "pear", [("spelling", 0, None), ("listening", 0, None)], servable=0, issue="no_sentences", pos=14, eta=3, eta_day="2026-12-27"),
                            fake_word("달", "moon", [("spelling", 0, None), ("listening", 0, None)], servable=0, issue="no_sentences", pos=15, eta=3, eta_day="2026-12-27")],
                "problems": []}
        fake["sync"] = {"run": {"id": "r9", "source": "cloud", "state": "failed", "started_at": now - 600_000, "updated_at": now - 60_000, "finished_at": now - 60_000,
                                "planned": 3, "done": 1, "run_url": url, "error": error}, "running": False, "can_dispatch": True}
        for g in ("studying", "next", "waiting", "problems"):
            for w in fake[g]: w["gen"] = None
        if reason:
            for g in ("waiting",):
                for w in fake[g]: w["gen"] = {"stage": "failed", "n": None, "total": None, "reason": reason}
        fake["studying"][0]["gen"] = {"stage": "done", "n": 15, "total": 15, "reason": None}
        return fake

    for label, scheme in (("dark", "dark"), ("light", "light")):
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        mode = {"body": None, "status": 200}
        page.route("**/words", lambda r: r.fulfill(status=mode["status"], content_type="application/json", body=json.dumps(mode["body"]), headers=cors))
        for name, error, reason in FAILURE_CASES:
            mode["body"], mode["status"] = page_data(error, reason), 200
            page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row")
            page.click('#screen-home a[href="#words"]')
            page.wait_for_selector("#words-run-error")
            check(page.inner_text("#words-run-error") == error, f"{name}: the run panel says why ({label})")
            check(page.inner_text("#words-run-state") == "Failed" and page.get_attribute("#words-run a.words-run-log", "href") == url, f"{name}: the run panel says Failed and links the log")
            if reason:
                check(page.locator(".word-fail").count() == 2 and page.inner_text('.word-row[data-lemma="배"] .word-fail') == f"Failed: {reason}", f"{name}: each affected word says why in the list ({label})")
            else:
                check(page.locator(".word-fail").count() == 0, f"{name}: no per-word reason when none was given")
            if label == "dark" or name in ("gemini-daily", "cloudflare-db"):
                page.screenshot(path=f"{shots}/failure-web-{name}{'' if label == 'dark' else '-light'}.png")
        # a failed run with no reason text still says to look at the log
        mode["body"] = page_data(None, None)
        page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row"); page.click('#screen-home a[href="#words"]'); page.wait_for_selector("#words-run-error")
        check(page.inner_text("#words-run-error") == "Failed: see the log", "a failed run without a reason says to see the log")

        # GET /words itself fails because D1's daily limit is reached: a clear message with the reset time, over the last copy
        mode["body"] = page_data("Gemini's free daily limit reached, resumes tomorrow", "Gemini's free daily limit reached, resumes tomorrow")
        page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row"); page.click('#screen-home a[href="#words"]'); page.wait_for_selector(".word-row")
        mode["status"], mode["body"] = 503, {"error": "Cloudflare's daily database limit is reached", "code": "d1_limit", "resets_at": now + 3 * 3600_000}
        page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row"); page.click('#screen-home a[href="#words"]')
        page.wait_for_selector("#words-note")
        note = page.inner_text("#words-note")
        check(note.startswith("Cloudflare's daily database limit is reached; Malmun works again after ") and re.search(r"after \d{1,2}:\d{2} (am|pm)( tomorrow)?\. This is the last copy\.$", note), f"D1 limit: clear message with the reset time and the last copy ({note!r})")
        check(page.locator(".word-row").count() == 4 and page.inner_text("#words-run-error").startswith("Gemini's free daily limit") and page.locator("#words-run a.words-run-log").count() == 1, "D1 limit: the last copy keeps the run panel's last known reason and Log link")
        check("server error" not in note.lower(), "D1 limit: not a generic error")
        page.screenshot(path=f"{shots}/failure-web-d1-limit-copy{'' if label == 'dark' else '-light'}.png")
        # other server errors with the copy
        mode["status"], mode["body"] = 500, {"error": "server error"}
        page.goto(base + "#home"); page.wait_for_selector("#home-modes .mode-row"); page.click('#screen-home a[href="#words"]'); page.wait_for_selector("#words-note")
        check(page.inner_text("#words-note") == "server error. This is the last copy.", "an ordinary server error keeps the copy and says so")
        ctx.close()

    # no copy saved yet: the limit message stands alone
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/words", lambda r: r.fulfill(status=503, content_type="application/json", body=json.dumps({"error": "Cloudflare's daily database limit is reached", "code": "d1_limit", "resets_at": now + 26 * 3600_000}), headers=cors))
    page.goto(base + "#words")
    page.wait_for_selector("#words-note")
    note = page.inner_text("#words-note")
    check(re.search(r"^Cloudflare's daily database limit is reached; Malmun works again after \d{1,2}:\d{2} (am|pm) (tomorrow|[A-Z][a-z]{2},? .*)\.$", note) is not None and page.locator(".word-row").count() == 0, f"D1 limit without a saved copy: the message alone ({note!r})")
    page.screenshot(path=f"{shots}/failure-web-d1-limit-nocopy.png")
    ctx.close()


def test_word_popup(browser, base, info, admin, errors):
    """The word popup on the listening card. Only the FAKE vocab API is involved (the Worker is the local fixture)."""
    ctl = info["ctl"]
    get_json(ctl + "/vocab-reset", method="POST", body={})
    get_json(ctl + "/vocab-probable/" + urllib.parse.quote("달"))  # known by reviews in the fake vocab API ...
    admin("/admin/vocab-refresh", "POST", {})  # ... and in the Worker's cache
    ctx = popup_context(browser, base, info)
    hosts = []
    ctx.on("request", lambda r: hosts.append(r.url))
    page = open_app(ctx, base, errors)
    reviews = []
    page.on("request", lambda r: r.url.endswith("/sync/reviews") and reviews.append(json.loads(r.post_data)))
    page.wait_for_selector("#show", timeout=20000)
    check(page.locator(".w").count() == 0 and page.locator("#word-card").count() == 0, "popup: no word spans and no popup before Show answer")
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.get_attribute("#origin a.hanja-link", "href") == "https://alexknight0.github.io/korean-dict/#h=%E9%AB%98" and page.inner_text("#origin") == "고 (高): High\n르다 어원",
          "origin: each hanja links to its dictionary page and the text is unchanged")
    check(page.inner_text("#ans-ko") == POPUP_KO and page.locator("#ans-ko .w").count() == 5, "popup: sentence text is unchanged and has 5 word spans")
    classes = page.eval_on_selector_all("#ans-ko .w", "es => es.map(e => e.dataset.lemma + ':' + e.className)")
    check(classes == ["책:w w-known", "고르다:w w-learning", "달:w w-probable", "별:w w-unknown", "의자:w w-ignored"], f"popup: spans carry their state class {classes}")
    colours = page.eval_on_selector_all("#ans-ko .w", "es => es.map(e => getComputedStyle(e).color)")
    check(colours[3] == "rgb(183, 121, 31)" and colours[1] == "rgba(0, 0, 0, 0)" and colours[0] != colours[3] and colours[0] == colours[2], f"popup: unknown amber, learning target gradient text (transparent), known/probable plain {colours}")
    check(page.eval_on_selector('#ans-ko .w[data-lemma="고르다"]', "e => getComputedStyle(e).borderBottomStyle + getComputedStyle(e).borderBottomWidth") in ("solid2.5px", "solid2px"), "popup: the target word has the gradient text and a solid underline")

    b0 = word_box(page, "의자")
    page.mouse.move((b0["l"] + b0["r"]) / 2, (b0["t"] + b0["b"]) / 2)
    page.wait_for_selector("#word-card")
    check(page.eval_on_selector('#ans-ko .w[data-lemma="의자"]', "e => getComputedStyle(e).backgroundColor") != "rgba(0, 0, 0, 0)", "popup: a word lights up under the mouse")
    page.mouse.move(5, 700)
    page.wait_for_selector("#word-card", state="detached")
    check(page.is_visible("#hide"), "hide: a Hide sentence button sits above Again and Good")
    page.click("#hide")
    check(page.query_selector("#ans-ko") is None and page.is_visible("#show") and page.locator("#word-card").count() == 0, "hide: the sentence is hidden again and Show answer is back")
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    page.keyboard.press("h")
    check(page.query_selector("#ans-ko") is None, "hide: the h key hides it too")
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    # hover over the particle part of 책을 (the right edge of the span) opens the card
    b = word_box(page, "책")
    page.mouse.move(b["r"] - 2, (b["t"] + b["b"]) / 2)
    page.wait_for_selector("#word-card")
    card = page.inner_text("#word-card")
    check("책" in card and "book" in card and "Known" in card, f"popup: hovering the particle opens the card with its meanings {card!r}")
    check(page.locator("#word-card .wc-state").count() == 0, "popup: a known word does not repeat its state above the buttons")
    check(page.locator("#word-card .wc-body > .wc-hanja").count() == 0 and page.locator("#word-card .wc-meaning .wc-hanja").count() == 1, "popup: the hanja are inside the meanings, not in a separate section")
    check(page.eval_on_selector('#ans-ko .w[data-lemma="책"]', "e => getComputedStyle(e).outlineStyle") == "solid", "popup: the word whose card is open is outlined")
    check(page.eval_on_selector('#ans-ko .w[data-lemma="책"]', "e => getComputedStyle(e).cursor") == "pointer", "popup: words have a pointer cursor")
    check(page.locator("#word-card .wc-meaning").count() == 3 and page.inner_text("#word-card .wc-meaning >> nth=0").startswith("book"),
          "popup: the meanings are listed one per row")
    check(page.locator("#word-card .wc-meaning .wc-mbody").count() == 2 and page.locator("#word-card .wc-mdefs").count() == 2 and "printed pages" in page.inner_text("#word-card .wc-mdefs >> nth=0") and "counting books" in page.inner_text("#word-card"),
          "popup: every meaning is expanded with its definitions (nothing to click open)")
    check(page.eval_on_selector("#word-card .wc-mp >> nth=0", "e => getComputedStyle(e).cursor + ':' + e.title") == "help:noun", "popup: the part of speech is hover-only: help cursor and its full name")
    hj = page.eval_on_selector_all("#word-card .wc-meaning >> nth=0 >> .wc-hanja-rows > *", "es => es.map(e => e.textContent)")
    check(hj == ["冊", "책", "book"] and page.inner_text("#word-card .wc-hanja-word") == "冊", f"popup: the hanja of the meaning are shown inside it {hj}")
    page.click("#word-card .wc-mtop >> nth=0")
    check(page.locator("#word-card .wc-mbody").count() == 2, "popup: clicking a meaning changes nothing")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/word-popup-desktop.png"))
    # layout: the word and Dictionary link on top, the buttons at the bottom, only the meanings in between scroll
    lay = page.evaluate("""() => { const c = document.getElementById('word-card'), h = c.querySelector('.wc-head'), b = c.querySelector('.wc-body'), f = c.querySelector('.wc-foot');
      return {ch: c.clientHeight, ov: getComputedStyle(c).overflowY, bo: getComputedStyle(b).overflowY, order: [...c.children].map(x => x.className),
        inside: [h, f].every(x => x.getBoundingClientRect().top >= c.getBoundingClientRect().top && x.getBoundingClientRect().bottom <= c.getBoundingClientRect().bottom),
        btns: f.querySelectorAll('[data-status]').length}; }""")
    check(lay["order"] == ["wc-head", "wc-body", "wc-foot"] and lay["bo"] == "auto" and lay["ov"] == "hidden" and lay["inside"] and lay["btns"] == 3, f"popup: fixed head and foot, scrolling middle {lay}")
    card = page.inner_text("#word-card")
    check("null" not in card and "undefined" not in card, f"popup: the card shows no null/undefined text {card!r}")
    check(page.get_attribute("#word-card .wc-dict", "href") == "https://alexknight0.github.io/korean-dict/#w=%EC%B1%85" and page.get_attribute("#word-card .wc-dict", "target") == "_blank",
          "popup: a dictionary link to korean-dict for the word")
    check(page.get_attribute("#word-card .wc-hanja-char", "href") == "https://alexknight0.github.io/korean-dict/#h=%E5%86%8A", "popup: each hanja character links to its korean-dict page")
    with page.expect_popup() as pop0:
        page.click("#word-card .wc-hanja-char")
    pop0.value.close()
    check(page.locator("#word-card .wc-mbody").count() == 2, "popup: clicking a hanja link leaves the meanings as they are")
    with page.expect_popup() as pop:  # the link opens in a new tab (the card must not swallow the click)
        page.click("#word-card .wc-dict")
    check("korean-dict/#w=" in pop.value.url, f"popup: clicking the dictionary link opens it {pop.value.url}")
    pop.value.close()
    page.wait_for_selector("#word-card")
    check(page.get_attribute('#word-card [data-status="known"]', "aria-pressed") == "true" and page.get_attribute('#word-card [data-status="learning"]', "aria-pressed") == "false", "popup: the current state button is marked")
    page.evaluate("window.__plays.length = 0")
    page.keyboard.press("r")
    check(page.evaluate("window.__plays.length") == 1 and page.locator("#word-card").count() == 1, "popup: replay hotkey works while the popup is open and keeps it open")
    check(page.evaluate("document.activeElement === document.body || !document.getElementById('word-card').contains(document.activeElement)"), "popup: the card does not take focus")
    page.mouse.move(5, 400)
    page.wait_for_selector("#word-card", state="detached")
    check(True, "popup: leaving the word closes the card")
    # moving from the word onto the card keeps it open
    page.mouse.move(b["r"] - 2, (b["t"] + b["b"]) / 2)
    page.wait_for_selector("#word-card")
    cb = page.eval_on_selector("#word-card", "e => { const r = e.getBoundingClientRect(); return {l: r.left, t: r.top, w: r.width, h: r.height}; }")
    page.mouse.move(cb["l"] + cb["w"] / 2, cb["t"] + 8, steps=5)
    page.wait_for_timeout(500)
    check(page.locator("#word-card").count() == 1, "popup: moving onto the card keeps it open")

    # probable -> learning: one delay call, days shown, spans recoloured
    b = word_box(page, "달")
    page.mouse.move(b["l"] + 2, (b["t"] + b["b"]) / 2)
    page.wait_for_function("document.querySelector('#word-card .wc-lemma')?.textContent === '달'")
    check("Probably known (reviews)" in page.inner_text("#word-card"), "popup: a probable word shows 'Probably known (reviews)'")
    page.click('#word-card [data-status="learning"]')
    page.wait_for_function("document.querySelector('#word-card .wc-delay')")
    check(page.inner_text("#word-card .wc-delay") == "Pushed back: needs 120 days (was 60)", "popup: delay result is shown: " + page.inner_text("#word-card .wc-delay"))
    check(page.get_attribute('#ans-ko .w[data-lemma="달"]', "class") == "w w-learning", "popup: the span turned learning")
    check(get_json(ctl + "/vocab-delays") == ["달"], "popup: delay was called exactly once, for 달")
    puts = [c for c in get_json(ctl + "/vocab-calls") if c["method"] == "PUT"]
    check(any(c["path"] == "/words/달" and c["body"]["status"] == "learning" for c in puts), "popup: the fake vocab API got PUT 달 learning")

    # known -> learning: the Worker always asks the API for a delay, which does nothing for a known word (no message); saved card updated
    b = word_box(page, "책")
    page.mouse.move(b["l"] + 2, (b["t"] + b["b"]) / 2)
    page.wait_for_function("document.querySelector('#word-card .wc-lemma')?.textContent === '책'")
    page.click('#word-card [data-status="learning"]')
    page.wait_for_function("document.querySelector('#ans-ko .w[data-lemma=\"책\"]').classList.contains('w-learning')")
    for _ in range(100):  # the change is sent in the background
        if get_json(ctl + "/vocab-delays") == ["달", "책"]: break
        page.wait_for_timeout(100)
    check(get_json(ctl + "/vocab-delays") == ["달", "책"], "popup: known -> learning asks the API for a delay (it is a no-op there)")
    check("Pushed back" not in page.inner_text("#word-card"), "popup: no delay message for a known word")
    saved = page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.words")
    check(saved["책"]["state"] == "learning" and saved["달"]["state"] == "learning", f"popup: the saved card holds the new states {saved['책']['state']}, {saved['달']['state']}")
    page.click('#word-card [data-status="unknown"]')
    page.wait_for_function("document.querySelector('#ans-ko .w[data-lemma=\"책\"]').classList.contains('w-unknown')")
    check(page.get_attribute('#word-card [data-status="unknown"]', "aria-pressed") == "true", "popup: Unknown is marked after changing to it")
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).ops.length === 0")
    puts = [c for c in get_json(ctl + "/vocab-calls") if c["method"] == "PUT" and c["path"] == "/words/책"]
    check([c["body"]["status"] for c in puts] == ["learning", "unknown"], f"popup: fake vocab API history for 책 {[c['body'] for c in puts]}")

    # a state change applies at once and is sent in the background: a request that fails stays queued, nothing is lost
    ctx.route("**/words/*/state", lambda r: r.abort())
    page.click('#word-card [data-status="known"]')
    check(page.get_attribute('#ans-ko .w[data-lemma="책"]', "class") == "w w-known" and page.get_attribute('#word-card [data-status="known"]', "aria-pressed") == "true",
          "popup: a change shows at once, before (and without) the server's answer")
    page.click('#word-card [data-status="learning"]')
    page.click('#word-card [data-status="known"]')
    ops = page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).ops")
    check([{k: v for k, v in o.items() if k != "at"} for o in ops] == [{"type": "state", "lemma": "책", "status": "known"}] and all(isinstance(o.get("at"), int) for o in ops),
          f"popup: one pending change per word, the newest, stamped with the time of the change {ops}")
    check("Can't reach" not in page.inner_text("#toast"), "popup: a failed send shows no error toast")
    ctx.unroute("**/words/*/state")
    puts_before = len([c for c in get_json(ctl + "/vocab-calls") if c["method"] == "PUT" and c["path"] == "/words/책"])
    # offline: the buttons still work (queued), and the change is sent when the connection is back
    ctx.set_offline(True)
    page.click('#word-card [data-status="unknown"]')
    check(page.get_attribute('#ans-ko .w[data-lemma="책"]', "class") == "w w-unknown" and not page.is_disabled('#word-card [data-status="known"]'),
          "popup: offline the buttons still work and the change shows at once")
    check(page.locator("#word-card .wc-note").count() == 0, "popup: no 'Connect to change' note any more")
    ctx.set_offline(False)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).ops.length === 0")
    puts = [c for c in get_json(ctl + "/vocab-calls") if c["method"] == "PUT" and c["path"] == "/words/책"]
    check(len(puts) == puts_before + 1 and puts[-1]["body"]["status"] == "unknown", f"popup: only the newest queued change reached the fake vocab API {[c['body']['status'] for c in puts]}")
    check(page.get_attribute('#ans-ko .w[data-lemma="책"]', "class") == "w w-unknown", "popup: the word stays unknown after the sync")

    # 1 / 2 work while the popup is open
    page.keyboard.press("2")
    page.wait_for_function("!document.getElementById('word-card')")
    page.wait_for_function("document.getElementById('show') !== null")
    check(any(e.get("rating") == 3 for p in reviews for e in p["events"]), "popup: hotkey 2 rated the card while the popup was open")
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.locator("#word-card").count() == 0, "popup: a new card starts without a popup")

    # 390px: the card stays inside the screen, whichever word is hovered, and nothing scrolls sideways
    page.set_viewport_size({"width": 390, "height": 844})
    for lemma in ("책", "의자"):
        b = word_box(page, lemma)
        page.mouse.move(b["l"] + 2, (b["t"] + b["b"]) / 2)
        page.wait_for_function(f"document.querySelector('#word-card .wc-lemma')?.textContent === '{lemma}'")
        r = page.eval_on_selector("#word-card", "e => { const r = e.getBoundingClientRect(); return [r.left, r.right, r.top, r.bottom]; }")
        dims = page.evaluate("[document.documentElement.scrollWidth, innerWidth]")
        check(r[0] >= 0 and r[1] <= 390 and r[2] >= 0 and r[3] <= 844 and dims[0] <= dims[1], f"popup: 390px, card inside the screen for {lemma} {r} {dims}")
        if lemma == "의자":
            tops = page.eval_on_selector_all("#word-card .wc-hanja-char", "es => es.map(e => Math.round(e.getBoundingClientRect().top))")
            check(len(tops) == 2 and tops[0] < tops[1], f"popup: the hanja characters are listed one below the other {tops}")
            page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/word-popup-phone.png"))
        page.mouse.move(5, 700)
        page.wait_for_selector("#word-card", state="detached")
    # a short window: the card stays BELOW the word (never over the sentence) and scrolls
    page.set_viewport_size({"width": 390, "height": 480})
    page.eval_on_selector('#ans-ko .w[data-lemma="별"]', "e => e.scrollIntoView({block: 'start'})")  # the answer cards are taller than a short window, so the card area scrolls
    b = word_box(page, "별")
    page.mouse.move(b["l"] + 2, (b["t"] + b["b"]) / 2)
    page.wait_for_function("document.querySelector('#word-card .wc-lemma')?.textContent === '별'")
    r = page.eval_on_selector("#word-card", "e => { const r = e.getBoundingClientRect(), b = e.querySelector('.wc-body'); return [r.top, r.bottom, b.scrollHeight, b.clientHeight]; }")
    b = word_box(page, "별")
    check(r[0] >= b["b"] and r[1] <= 480 and r[2] > r[3], f"popup: in a short window the card is below the word, inside the screen and its meanings scroll {r} word bottom {b['b']}")
    foot = page.eval_on_selector("#word-card .wc-foot", "e => e.getBoundingClientRect().bottom")
    page.wait_for_selector("#word-card .wc-learn")  # (the popup is drawn again when the info route answers: scroll after that)
    page.eval_on_selector("#word-card .wc-body", "e => { e.scrollTop = 60; }")
    page.click('#word-card [data-status="known"]')  # a state change must not scroll the meanings back to the top
    check(page.eval_on_selector("#word-card .wc-body", "e => e.scrollTop") > 0, "popup: a state change keeps the scroll position of the meanings")
    check(page.eval_on_selector("#word-card .wc-foot", "e => e.getBoundingClientRect().bottom") == foot and page.is_visible('#word-card [data-status="unknown"]'), "popup: the buttons stay in place while the meanings scroll")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/word-popup-short.png"))
    page.set_viewport_size({"width": 390, "height": 844})
    page.mouse.move(5, 700)
    page.wait_for_selector("#word-card", state="detached")
    check(not any("vocab-api.alexknight0" in u for u in hosts), "popup: no request went to the real vocab API")
    ctx.close()

    # touch: tap opens, second tap closes, tap elsewhere closes
    ctx = popup_context(browser, base, info, viewport={"width": 390, "height": 844}, touch=True)
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    page.tap("#show")
    page.wait_for_selector("#ans-ko .w")
    page.tap('#ans-ko .w[data-lemma="별"]')
    page.wait_for_selector("#word-card")
    check("meaning 1" in page.inner_text("#word-card"), "popup: a tap opens the card on touch")
    page.tap('#ans-ko .w[data-lemma="별"]')
    page.wait_for_selector("#word-card", state="detached")
    check(True, "popup: a second tap on the word closes the card")
    page.tap('#ans-ko .w[data-lemma="별"]')
    page.wait_for_selector("#word-card")
    page.tap("#card .kind")
    page.wait_for_selector("#word-card", state="detached")
    check(True, "popup: a tap elsewhere closes the card")
    page.tap('#ans-ko .w[data-lemma="의자"]')
    page.wait_for_selector("#word-card")
    page.tap('#ans-ko .w[data-lemma="별"]')
    page.wait_for_function("document.querySelector('#word-card .wc-lemma')?.textContent === '별'")
    check(page.locator("#word-card").count() == 1, "popup: tapping another word switches the card")
    ctx.close()


def test_listening_rotation(browser, base, info, errors):
    """Again on a listening card brings it back with the word's next sentence (prompt.alts), and its popup has word data."""
    ctx = new_context(browser, base, info)
    card = popup_card("sa1")
    alt = lambda sid: {"sentenceId": sid, "audioUrl": f"/audio/{sid}", "ko": POPUP_KO, "en": f"alt {sid}", "lemma": "고르다", "word": "to choose", "origin": ""}
    card["prompt"]["alts"] = [alt("sa2"), alt("sa3")]
    card["state"] = 1
    card["preview"] = {"again": {"state": 1, "due": int(time.time() * 1000) + 60000, "in": 60000, "stability": 1}, "good": {"state": 2, "due": 0, "in": 86400000, "stability": 5}}

    def serve(route):
        data = route.fetch().json()
        data["cards"] = [card]
        route.fulfill(status=200, content_type="application/json", body=json.dumps(data))

    ctx.route("**/sync/batch**", serve)
    ctx.route("**/sentences/words", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"sentences": {
        sid: {"segs": card["prompt"]["segs"], "words": POPUP_WORDS} for sid in ("sa2", "sa3")}})))
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    first = lambda: page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.sentenceId")
    check(first() == "sa1", "rotation: the card starts with its own sentence")
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.alts.every(a => a.segs)", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    page.keyboard.press("1")
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.sentenceId !== 'sa1'", timeout=10000)
    st = page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt")
    check(st["sentenceId"] == "sa2" and [a["sentenceId"] for a in st["alts"]] == ["sa3", "sa1"] and st["segs"], f"rotation: Again brings the card back with the next sentence, with word data {st['sentenceId']} {[a['sentenceId'] for a in st['alts']]}")
    ctx.close()


def test_ask_ai(browser, base, info, admin, errors):
    """Ask AI on the word popup: a streamed chat (fake Gemini behind the local Worker) with the sentence and word marked."""
    ctl = info["ctl"]
    get_json(ctl + "/gemini-reset", method="POST", body={})
    admin("/admin/sentences", "POST", {"sentences": [{"id": "askchat", "lemma": "고르다", "ko": POPUP_KO, "en": "popup sentence", "lemmas": ["책", "고르다", "달", "별", "의자"], "voice": "Leda"}]})
    ctx = popup_context(browser, base, info, viewport={"width": 390, "height": 844}, sid="askchat")
    chat_reqs = []
    ctx.on("request", lambda r: r.url.endswith("/chat") and r.method == "POST" and chat_reqs.append({"auth": r.headers.get("authorization", ""), "body": json.loads(r.post_data)}))
    urls = []
    ctx.on("request", lambda r: urls.append(r.url))
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    b = word_box(page, "책")
    page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
    page.wait_for_selector("#word-card .wc-ask")
    check(page.locator("#chat").count() == 0, "ask ai: no chat until the button is pressed")
    page.click("#word-card .wc-ask")
    page.wait_for_selector("#chat")
    check(page.locator("#word-card").count() == 0, "ask ai: the popup makes way for the chat")
    check(page.inner_text("#chat .chat-ko") == POPUP_KO and page.inner_text("#chat .chat-ko mark") == "책을" and page.inner_text("#chat-lemma") == "책",
          "ask ai: the sentence is shown with the word (and its particle) marked")
    check("popup sentence" in page.inner_text("#chat .chat-en"), "ask ai: the English is shown")
    page.wait_for_selector("#chat-thinking, #chat .chat-model")
    page.wait_for_selector("#chat .chat-md strong")
    check(page.locator("#chat-send").inner_text() == "Stop", "ask ai: Stop is offered while the answer streams in")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    check(page.inner_text("#chat .chat-md strong >> nth=0") == "Meaning here" and page.inner_text("#chat .chat-md em") == "this"
          and page.locator("#chat .md-marker").all_inner_texts() == ["1.", "2.", "•"], "ask ai: the answer is rendered as Markdown (bold, italic, numbers, bullets)")
    check(len(chat_reqs) == 1 and chat_reqs[0]["auth"].startswith("Bearer ") and chat_reqs[0]["body"] == {"sentence": "askchat", "start": 0, "end": 2, "lemma": "책", "messages": []},
          f"ask ai: the first request names the sentence, the word's place and no messages {chat_reqs[:1]}")
    gem = get_json(ctl + "/gemini-calls")
    check(len(gem) == 1 and "【책을】" in gem[0]["body"]["contents"][0]["parts"][0]["text"], "ask ai: Gemini got the opening question with the word marked")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-answer.png"))

    # follow-up
    page.fill("#chat-input", "Why the particle?")
    page.press("#chat-input", "Enter")
    page.wait_for_selector("#chat .chat-user")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send' && document.body.innerText.includes('3 messages so far')", timeout=15000)
    check(page.locator("#chat .chat-user").inner_text() == "Why the particle?" and page.locator("#chat .chat-model").count() == 2, "ask ai: a follow-up shows the question and a second answer")
    check([m["role"] for m in chat_reqs[-1]["body"]["messages"]] == ["model", "user"], "ask ai: the follow-up request carries the answer and the question")
    check("null" not in page.inner_text("#chat-messages") and "undefined" not in page.inner_text("#chat-messages"), "ask ai: no null/undefined text in the messages")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-followup.png"))

    # stop
    page.fill("#chat-input", "And in the past tense?")
    page.press("#chat-input", "Enter")
    page.click("#chat-send")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send' && !document.querySelector('#chat-input').disabled", timeout=5000)
    check(True, "ask ai: Stop ends the answer and gives the box back")

    # ask again: a fresh first answer, follow-ups dropped
    page.click("#chat-again")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    check(page.locator("#chat .chat-user").count() == 0 and page.locator("#chat .chat-model").count() == 1 and chat_reqs[-1]["body"]["messages"] == [],
          "ask ai: Ask again starts over with the opening question")

    # close and reopen keeps the chat; Escape closes
    page.keyboard.press("Escape")
    page.wait_for_selector("#chat", state="detached")
    page.click("#ans-ko .w[data-lemma='책']")
    page.hover("#ans-ko .w[data-lemma='책']")
    page.wait_for_selector("#word-card .wc-ask")
    n = len(chat_reqs)
    page.click("#word-card .wc-ask")
    page.wait_for_selector("#chat .chat-md strong")
    check(len(chat_reqs) == n, "ask ai: reopening the same word's chat shows it again without asking")
    page.click("#chat-close")
    check(page.locator("#chat").count() == 0, "ask ai: the close button closes it")

    # an error event, then Try again
    fail = {"on": True}

    def route(r):
        if fail["on"] and r.request.method == "POST":
            fail["on"] = False
            r.fulfill(status=200, content_type="text/event-stream", headers={"Access-Control-Allow-Origin": r.request.headers.get("origin", "*")},
                      body='data: {"error":"Gemini is busy, try again in a minute.","code":"THROTTLED"}\n\n')
        else:
            r.fallback()

    b = word_box(page, "별")
    page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
    page.wait_for_selector("#word-card .wc-ask")
    page.route("**/chat", route)
    page.click("#word-card .wc-ask")
    page.wait_for_selector("#chat-error")
    check("busy" in page.inner_text("#chat-error") and page.locator("#chat-input").is_disabled(), "ask ai: an error shows its message and waits for Try again")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-error.png"))
    page.click("#chat-retry")
    page.wait_for_selector("#chat .chat-md strong")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    check(page.locator("#chat-error").count() == 0 and page.locator("#chat .chat-model").count() == 1 and not page.locator("#chat-input").is_disabled(), "ask ai: Try again gets the answer")
    check(chat_reqs[-1]["body"]["lemma"] == "별" and chat_reqs[-1]["body"]["messages"] == [], "ask ai: the retry asks the opening question again")

    # the review keys do nothing while the chat is open
    page.click("#chat-input")
    page.keyboard.type("1 2 h r z")
    check(page.locator("#chat").count() == 1 and page.locator("#ans-ko").count() == 1, "ask ai: typing in the chat does not rate, hide or undo")
    check(not any("generativelanguage" in u for u in urls), "ask ai: nothing goes to Gemini from the page (only to the Worker)")
    ctx.close()

    # desktop width
    ctx = popup_context(browser, base, info, viewport={"width": 1100, "height": 800}, sid="askchat")
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    b = word_box(page, "고르다")
    page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
    page.click("#word-card .wc-ask")
    page.wait_for_function("document.querySelector('#chat-send')?.textContent === 'Send' && document.querySelectorAll('#chat .chat-model').length === 1", timeout=15000)
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-desktop.png"))
    ctx.close()


def test_ask_ai_saved_sentence(browser, base, info, admin, errors):
    """Ask AI: chats survive a reload (localStorage), the whole-sentence chat, no suggested follow-up chips, the close button at the bottom, and stopping an answer then asking again."""
    ctl = info["ctl"]
    get_json(ctl + "/gemini-reset", method="POST", body={})
    admin("/admin/sentences", "POST", {"sentences": [{"id": "askchat2", "lemma": "고르다", "ko": POPUP_KO, "en": "popup sentence", "lemmas": ["책", "고르다", "달", "별", "의자"], "voice": "Leda"}]})
    ctx = popup_context(browser, base, info, viewport={"width": 390, "height": 844}, sid="askchat2")
    chat_reqs = []
    ctx.on("request", lambda r: r.url.endswith("/chat") and r.method == "POST" and chat_reqs.append(json.loads(r.post_data)))
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.locator("#ask-sentence").count() == 1, "ask ai: the answer has an 'Ask about the whole sentence' button")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-sentence-button.png"))

    # whole sentence: no word in the request, nothing marked, and no suggested follow-up chips
    page.click("#ask-sentence")
    page.wait_for_selector("#chat")
    page.wait_for_selector("#chat .chat-md")
    page.wait_for_function("!document.querySelector('#chat-send').textContent.includes('Stop')", timeout=15000)
    check(chat_reqs[0] == {"sentence": "askchat2", "messages": []}, f"ask ai: the whole-sentence request has no word {chat_reqs[:1]}")
    check(page.locator("#chat .chat-ko mark").count() == 0 and page.inner_text("#chat-lemma") == "Whole sentence", "ask ai: the whole sentence is shown with nothing marked")
    check(page.locator("#chat-chips, .chat-chip").count() == 0, "ask ai: no suggested follow-up questions")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/askai-web-sentence.png"))

    # a typed follow-up
    page.fill("#chat-input", "Say it more casually")
    page.press("#chat-input", "Enter")
    page.wait_for_function("document.querySelectorAll('#chat .chat-model').length === 2 && document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    check(chat_reqs[-1]["messages"][-1] == {"role": "user", "text": "Say it more casually"}, "ask ai: a typed question is sent as a follow-up")

    # the close button at the bottom (next to the box, in thumb reach) closes it
    box = page.locator("#chat-close-bottom").bounding_box()
    check(box["y"] > 844 * 0.8, f"ask ai: the bottom close button is in the lower part of the screen {box}")
    page.click("#chat-close-bottom")
    check(page.locator("#chat").count() == 0, "ask ai: the bottom close button closes the chat")

    # stop an answer before any text came, then ask another question: both work (the model must take turns)
    b = word_box(page, "책")
    page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
    page.wait_for_selector("#word-card .wc-ask")
    page.click("#word-card .wc-ask")
    page.wait_for_selector("#chat .chat-md")
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    get_json(ctl + "/gemini-slow", method="POST", body={})
    page.fill("#chat-input", "first question, stopped at once")
    page.press("#chat-input", "Enter")
    page.wait_for_selector("#chat-thinking")
    page.click("#chat-send")  # Stop
    page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'")
    check(page.locator("#chat .chat-user").count() == 0 and page.locator("#chat .chat-model").count() == 1,
          "ask ai: a question stopped before any answer text is dropped (nothing dangling)")
    get_json(ctl + "/gemini-reset", method="POST", body={})
    page.fill("#chat-input", "second question")
    page.press("#chat-input", "Enter")
    page.wait_for_function("document.querySelectorAll('#chat .chat-model').length === 2 && document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
    check(page.locator("#chat-error").count() == 0 and page.locator("#chat .chat-user").inner_text() == "second question",
          "ask ai: after stopping an answer the next question works (no 'must take turns' error)")
    check([m["role"] for m in chat_reqs[-1]["messages"]] == ["model", "user"], f"ask ai: the next request takes turns {chat_reqs[-1]}")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/askai-web-after-stop.png"))
    n = len(chat_reqs)
    page.click("#chat-close-bottom")

    # reload the page: both chats are still there, and opening them asks nothing
    stored = page.evaluate("localStorage.getItem('korean-srs:chats')")
    check(stored and "askchat2:all" in stored and "askchat2:0:책" in stored, "ask ai: the chats are saved in localStorage")
    page.reload()
    page.wait_for_selector("#show", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    page.click("#ask-sentence")
    page.wait_for_selector("#chat .chat-md")
    check(page.locator("#chat .chat-model").count() == 2 and page.locator("#chat .chat-user").count() == 1 and len(chat_reqs) == n,
          "ask ai: after a reload the sentence chat shows the saved conversation without a request")
    page.screenshot(path=os.path.expanduser("~/.tmp/malmun-shots/ask-ai-saved.png"))
    page.click("#chat-close")
    b = word_box(page, "책")
    page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
    page.click("#word-card .wc-ask")
    page.wait_for_selector("#chat .chat-md")
    check(page.locator("#chat .chat-model").count() == 2 and page.locator("#chat .chat-user").count() == 1 and len(chat_reqs) == n, "ask ai: after a reload the word chat is saved too")
    ctx.close()


# ---------------------------------------------------------------- batch task: spelling off, Hide answer, menu + banner, split fix
SHOTS = os.path.expanduser("~/.tmp/malmun-shots")
CORS = {"Access-Control-Allow-Origin": "*"}


def spelling_card(lemma, english, ko, state=2, **extra):
    step = lambda n: {"state": 2, "due": 0, "in": n, "stability": 1}
    return {"id": f"{lemma}:spelling", "kind": "spelling", "lemma": lemma, "state": state, "due": 0, "stability": 5, "reps": 3, "lapses": 0, "isNew": state == 0,
            "preview": {"again": step(60000), "good": step(86400000)}, "prompt": {"english": english, "ko": ko, "hint": {"pattern": "_" * len(ko)}}, **extra}


def mock_batch(ctx, state):
    """/sync/batch answers the real fixture batch with state['cards'] (and counts.new_left = state['new_left'] when given)."""
    def serve(route):
        data = route.fetch().json()
        now = data["now"]
        data["cards"] = [c(now) if callable(c) else c for c in state["cards"]]
        if "new_left" in state:
            data["counts"] = {**(data.get("counts") or {}), "new_left": state["new_left"]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(data))
    ctx.route("**/sync/batch**", serve)


def test_spelling_off(browser, base, info, errors):
    """"No spelling" next to Undo above the input; Undo takes it back; the Words page turns spelling back on (all answered by routes)."""
    os.makedirs(SHOTS, exist_ok=True)
    for scheme in ("dark", "light"):
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        state = {"cards": [spelling_card("삽", "shovel", "삽"), spelling_card("파다", "to dig", "파다")]}
        mock_batch(ctx, state)
        calls = []
        def spelling(route):
            body = json.loads(route.request.post_data)
            calls.append((urllib.parse.unquote(route.request.url.split("/words/")[1].split("/")[0]), body["off"]))
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"lemma": calls[-1][0], "spelling_off": body["off"]}), headers=CORS)
        ctx.route("**/words/*/spelling", spelling)
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        page.wait_for_selector("#typed", timeout=20000)
        u, o, t = (page.locator(x).bounding_box() for x in ("#undo-low", "#spelling-off", "#typed"))
        check(u["y"] + u["height"] <= t["y"] and abs(u["y"] - o["y"]) < 3 and o["x"] > u["x"] + u["width"] - 1, f"spelling off ({scheme}): Undo above the input, 'No spelling' right of it {u} {o}")
        check(page.is_disabled("#undo-low") and page.inner_text("#spelling-off") == "No spelling", f"spelling off ({scheme}): Undo is disabled with nothing to undo")
        page.screenshot(path=f"{SHOTS}/batch-web-spelling-ask-{scheme}.png")
        if scheme == "light":
            ctx.close()
            continue
        page.click("#spelling-off")
        page.wait_for_function("document.getElementById('prompt-en')?.textContent === 'to dig'")
        check(page.inner_text("#toast").startswith("Spelling is off for 삽"), f"spelling off: toast says it ({page.inner_text('#toast')!r})")
        page.wait_for_function("document.getElementById('c-sync').textContent === 'Synced'", timeout=10000)
        check(calls == [("삽", True)], f"spelling off: POST /words/삽/spelling {{off: true}} {calls}")
        check(page.is_enabled("#undo-low") and page.is_enabled("#undo"), "spelling off: Undo is enabled now")
        page.screenshot(path=f"{SHOTS}/batch-web-spelling-off-toast.png")
        page.click("#undo-low")
        page.wait_for_function("document.getElementById('prompt-en')?.textContent === 'shovel'")
        page.wait_for_function("document.getElementById('c-sync').textContent === 'Synced'", timeout=10000)
        check(calls == [("삽", True), ("삽", False)], f"spelling off: Undo brings the card back first and sends spelling_on {calls}")
        check(page.is_disabled("#undo-low"), "spelling off: nothing left to undo after that")
        # the old Undo button (and key z) also takes it back; an answer ends it
        page.click("#spelling-off")
        page.wait_for_function("document.getElementById('prompt-en')?.textContent === 'to dig'")
        page.click("#undo")
        page.wait_for_function("document.getElementById('prompt-en')?.textContent === 'shovel'")
        check(page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).history.length") == 0, "spelling off: the top Undo button takes back the spelling-off, not an answer")
        page.click("#spelling-off")
        type_and_check(page, "파다")
        page.click("#good")
        page.wait_for_selector("#extra, #refresh, #prompt-en, #show")
        check(page.is_enabled("#undo") and page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).history.length") == 1, "spelling off: after an answer, Undo is the answer's again")
        ctx.close()

    # the Words page: badge, chip and the button that turns it back on (online only)
    now = int(time.time() * 1000)
    word = fake_word("삽", "shovel", [("spelling", 2, now + 3 * 86400e3), ("listening", 1, now - 1000)], servable=14)
    word["cards"][0]["suspended"] = True
    word["spelling_off"] = True
    word2 = fake_word("파다", "to dig", [("spelling", 3, now + 20 * 60e3), ("listening", 0, None)], servable=2)
    word2["cards"][0]["suspended"] = False
    word2["spelling_off"] = False
    fake = {"now": now, "day": "2026-12-24", "new_per_day": 10, "new_limit": 10, "new_left": 4, "counts": {"studying": 2, "next": 0, "creating": 0, "waiting": 0, "problems": 0, "learning_in_vocab": 2},
            "studying": [word, word2], "next": [], "waiting": [], "problems": [], "sync": None}
    for label, vp in (("phone", {"width": 390, "height": 844}), ("desktop", {"width": 1100, "height": 800})):
        ctx = new_context(browser, base, info, viewport=vp)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme="dark")
        calls = []
        page.route("**/words", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(fake), headers=CORS))
        def spelling(route):
            body = json.loads(route.request.post_data)
            calls.append((urllib.parse.unquote(route.request.url.split("/words/")[1].split("/")[0]), body["off"]))
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"lemma": "삽", "spelling_off": body["off"]}), headers=CORS)
        page.route("**/words/*/spelling", spelling)
        page.goto(base + "#words")
        page.wait_for_selector("#words-list .word-row", timeout=15000)
        badge = page.inner_text('.word-row[data-lemma="삽"] .word-badge[data-kind="spelling"]')
        check(badge == "S off" and page.inner_text('.word-row[data-lemma="파다"] .word-badge[data-kind="spelling"]') != "S off", f"words ({label}): the spelling badge of a word with spelling off says 'S off' ({badge!r})")
        page.click('.word-row[data-lemma="삽"] .word-main')
        check(page.inner_text('.word-row[data-lemma="삽"] .word-spelling') == "Turn spelling on" and "spelling off" in page.inner_text('.word-row[data-lemma="삽"] .word-card-chip[data-kind="spelling"]'),
              f"words ({label}): the detail has 'Turn spelling on' and the chip says spelling off")
        page.click('.word-row[data-lemma="파다"] .word-main')
        check(page.inner_text('.word-row[data-lemma="파다"] .word-spelling') == "Turn spelling off", f"words ({label}): a word with spelling on offers 'Turn spelling off'")
        page.screenshot(path=f"{SHOTS}/batch-web-words-spelling-off{'' if label == 'phone' else '-desktop'}.png")
        page.click('.word-row[data-lemma="삽"] .word-spelling')
        page.wait_for_function("document.getElementById('toast').textContent === 'Spelling is on'")
        check(calls == [("삽", False)], f"words ({label}): Turn spelling on sends POST /words/삽/spelling {{off: false}} {calls}")
        ctx.close()


def test_hide_answer_spelling(browser, base, info, errors):
    """The top-left button of a checked spelling answer is "Hide answer": back to typing, the typed text kept."""
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    mock_batch(ctx, {"cards": [spelling_card("삽", "shovel", "삽"), spelling_card("파다", "to dig", "파다")]})
    page = open_app(ctx, base, errors)
    page.emulate_media(color_scheme="dark")
    page.wait_for_selector("#typed", timeout=20000)
    type_and_check(page, "삼")
    check(page.inner_text("#hide-answer") == "Hide answer" and page.locator("#undo-low").count() == 0, "hide answer: a checked spelling card has 'Hide answer' where Undo was")
    h, a, g = (page.locator(x).bounding_box() for x in ("#hide-answer", "#again", "#good"))
    check(h["y"] + h["height"] <= a["y"] and h["x"] <= a["x"] + 2, f"hide answer: above-left of Again and Good {h} {a}")
    page.screenshot(path=f"{SHOTS}/batch-web-spelling-answer.png")
    page.click("#hide-answer")
    page.wait_for_selector("#typed")
    page.wait_for_function("document.activeElement.id === 'typed'")
    check(page.input_value("#typed") == "삼" and page.locator("#verdict").count() == 0, "hide answer: back to the input with the typed text kept and focused")
    check(page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).history.length") == 0 and page.inner_text("#prompt-en") == "shovel", "hide answer: nothing was answered or undone")
    page.screenshot(path=f"{SHOTS}/batch-web-spelling-after-hide.png")
    page.fill("#typed", "삽")
    page.press("#typed", "Enter")
    page.wait_for_selector("#verdict")
    check("Correct" in page.inner_text("#verdict"), "hide answer: the text can be changed and checked again")
    page.locator("#hide-answer").blur()
    page.keyboard.press("h")
    page.wait_for_selector("#typed")
    check(page.input_value("#typed") == "삽", "hide answer: key h does it too")
    # listening keeps its own 'Hide sentence'
    ctx.close()


def test_extra_menu_and_banner(browser, base, info, errors):
    """⋮ menu 'Add N new cards' at any time; the 'Reviewing ahead' banner for a not-yet-due card with no new cards left."""
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    soon = lambda now: spelling_card("파다", "to dig", "파다", state=1, due=now + 8 * 60_000, preview={"again": {"state": 1, "due": now + 60_000, "in": 60000, "stability": 1}, "good": {"state": 2, "due": now + 86400_000, "in": 86400000, "stability": 2}})
    state = {"cards": [soon], "new_left": 0}
    mock_batch(ctx, state)
    extra = []
    def extra_new(route):
        extra.append(route.request.post_data)
        state["cards"] = [spelling_card("삽", "shovel", "삽", state=0), soon]  # the next batch has the new cards
        state["new_left"] = 9
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"day": "2026-12-24", "extra": 10}), headers=CORS)
    ctx.route("**/cards/extra-new", extra_new)
    page = open_app(ctx, base, errors)
    page.emulate_media(color_scheme="dark")
    page.wait_for_selector("#typed", timeout=20000)
    check(page.is_visible("#early-banner") and re.fullmatch(r"Reviewing ahead: due in [78] min\. Click to study \d+ more new cards\.", page.inner_text("#early-banner")) is not None, f"banner: shown for a card due in 8 min with no new cards left ({page.inner_text('#early-banner')!r})")
    page.screenshot(path=f"{SHOTS}/batch-web-early-banner.png")
    page.click("#early-banner")
    page.wait_for_function("document.getElementById('prompt-en')?.textContent === 'shovel'", timeout=10000)
    check(len(extra) == 1 and page.is_hidden("#early-banner") and page.inner_text("#c-new") == "1", f"banner: a click adds new cards and the new card shows (extra-new {extra})")
    # menu in the middle of a card: it keeps the card and what was typed
    page.fill("#typed", "삼")
    page.click("#more")
    check(page.is_visible("#more-menu") and re.fullmatch(r"Add \d+ new cards", page.inner_text("#menu-extra")) is not None and page.locator("#menu-split").count() == 0,
          f"menu: ⋮ opens a menu with Add N new cards, no split item on a spelling card ({page.inner_text('#more-menu')!r})")
    page.screenshot(path=f"{SHOTS}/batch-web-menu-open.png")
    page.keyboard.press("Escape")
    check(page.is_hidden("#more-menu"), "menu: Escape closes it")
    page.click("#more")
    page.mouse.click(200, 400)
    check(page.is_hidden("#more-menu"), "menu: a click outside closes it")
    page.click("#more")
    page.click("#menu-extra")
    page.wait_for_function("document.getElementById('toast').textContent.startsWith('Added')", timeout=10000)
    check(len(extra) == 2 and page.input_value("#typed") == "삼" and page.inner_text("#prompt-en") == "shovel", f"menu: Add N new cards works mid-card and keeps the card and the typed text ({len(extra)})")
    # not for a due card
    ctx.close()
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    mock_batch(ctx, {"cards": [lambda now: spelling_card("파다", "to dig", "파다", state=1, due=now - 1000)], "new_left": 0})
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#typed", timeout=20000)
    check(page.is_hidden("#early-banner"), "banner: not shown for a card that is due")
    ctx.close()
    # still new cards in the queue: no banner either
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    mock_batch(ctx, {"cards": [soon, spelling_card("삽", "shovel", "삽", state=0)], "new_left": 5})
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#typed", timeout=20000)
    check(page.is_hidden("#early-banner") and page.inner_text("#prompt-en") == "shovel", "banner: not shown while a new card is left")
    ctx.close()


SPLIT_KO = "발밑을 고르다"
SPLIT_WORDS = {"발": {"en": "foot", "hanja": [], "state": "known"}, "밑": {"en": "underneath", "hanja": [], "state": "learning"}, "을": {"en": "object particle", "hanja": [], "state": "known"},
               "고르다": {"en": "to choose", "hanja": [], "state": "learning"}, "보다": {"en": "to see", "hanja": [], "state": "known"},
               "발밑": {"en": "underfoot", "hanja": [], "state": "unknown"}}


def split_sentence(ko, last, fixed=False):
    head = [[0, 2, "발밑"], [2, 3, "을"]] if fixed else [[0, 1, "발"], [1, 2, "밑"], [2, 3, "을"]]
    a = ko.index(" ") + 1
    return {"segs": head + [[a, a + len(last), last]], "words": {k: dict(v) for k, v in SPLIT_WORDS.items()}}


def test_split_fix(browser, base, info, errors):
    """Fix word split: merge 발 + 밑 on one sentence, saved with POST /split-fixes; another sentence with the same chunk shows the merged word."""
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    ALT_KO = "발밑을 보다"
    card = popup_card("sa1")
    card["prompt"].update({"ko": SPLIT_KO, "lemma": "고르다", "origin": "", **split_sentence(SPLIT_KO, "고르다")})
    alt = {"sentenceId": "sa2", "audioUrl": "/audio/sa2", "ko": ALT_KO, "en": "alt sentence", "lemma": "고르다", "word": "to choose", "origin": ""}
    card["prompt"]["alts"] = [alt]
    card["state"] = 1
    card["preview"] = {"again": {"state": 1, "due": int(time.time() * 1000) + 60000, "in": 60000, "stability": 1}, "good": {"state": 2, "due": 0, "in": 86400000, "stability": 5}}
    mock_batch(ctx, {"cards": [card]})
    saved = {"fixed": False}
    posts = []
    def sentence_words(route):
        ids = json.loads(route.request.post_data)["ids"]
        route.fulfill(status=200, content_type="application/json", headers=CORS,
                      body=json.dumps({"sentences": {i: split_sentence(ALT_KO, "보다", saved["fixed"]) for i in ids}}))
    ctx.route("**/sentences/words", sentence_words)
    def split_fix(route):
        body = json.loads(route.request.post_data)
        posts.append(body)
        if body["segs"]:
            saved["fixed"] = True
        else:
            saved["fixed"] = False
        route.fulfill(status=200, content_type="application/json", headers=CORS,
                      body=json.dumps({"chunk": "발밑을", "chunks": ["발밑을"], "sentences": {body["sentenceId"]: split_sentence(SPLIT_KO, "고르다", saved["fixed"])}}))
    ctx.route("**/split-fixes", split_fix)
    page = open_app(ctx, base, errors)
    page.emulate_media(color_scheme="dark")
    page.wait_for_selector("#show", timeout=20000)
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.alts.every(a => a.segs)", timeout=20000)
    page.click("#more")
    check(page.locator("#menu-split").count() == 0, "split: no 'Fix word split' before the answer is shown")
    page.keyboard.press("Escape")
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.eval_on_selector_all("#ans-ko .w", "es => es.map(e => e.textContent)") == ["발", "밑", "을", "고르다"], "split: the sentence starts as four words")
    page.click("#more")
    page.click("#menu-split")
    page.wait_for_selector("#split-dialog[open]")
    check(page.locator(".sp-chunk").count() == 2 and page.locator('.sp-chunk[data-core="발밑을"] .sp-run').count() == 3, "split: the dialog lists the chunks with a run per word")
    page.screenshot(path=f"{SHOTS}/batch-web-split-before.png")
    # reset a chunk (no changes before it): sends segs null naming the chunk
    page.click('.sp-chunk[data-core="발밑을"] .sp-reset')
    page.click("#split-save")
    page.wait_for_selector("#split-dialog", state="hidden")
    check(posts == [{"sentenceId": "sa1", "segs": None, "at": [0, 3]}], f"split: Reset to default then Save sends segs null with the chunk {posts}")
    posts.clear()
    page.click("#more")
    page.click("#menu-split")
    page.wait_for_selector("#split-dialog[open]")
    page.click('.sp-chunk[data-core="발밑을"] .sp-toggle[data-i="0"]')
    check(page.input_value('.sp-chunk[data-core="발밑을"] .sp-lemma-input') == "발밑" and page.locator('.sp-chunk[data-core="발밑을"] .sp-run.joined').count() == 1, "split: joining 발 and 밑 proposes the word 발밑")
    page.screenshot(path=f"{SHOTS}/batch-web-split-dialog-merged.png")
    page.fill('.sp-chunk[data-core="발밑을"] .sp-lemma-input', "발밑")
    page.click("#split-save")
    page.wait_for_selector("#split-dialog", state="hidden")
    check(posts == [{"sentenceId": "sa1", "segs": [[0, 2, "발밑"], [2, 3, "을"]]}], f"split: Save sends the merged segs in sentence offsets {posts}")
    classes = page.eval_on_selector_all("#ans-ko .w", "es => es.map(e => e.textContent + ':' + e.className)")
    check(classes == ["발밑:w w-unknown", "을:w w-known", "고르다:w w-learning"], f"split: the sentence shows the merged word with its own state {classes}")
    page.screenshot(path=f"{SHOTS}/batch-web-split-after-merge.png")
    # the other sentence with the same chunk was refreshed too: it shows up after Again (the card comes back with sa2)
    alt_segs = page.evaluate("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.alts[0].segs")
    check(alt_segs[0] == [0, 2, "발밑"], f"split: the other sentence with the chunk got the fixed split {alt_segs}")
    page.keyboard.press("1")
    page.wait_for_function("JSON.parse(localStorage.getItem('korean-srs:state')).queue[0].prompt.sentenceId === 'sa2'", timeout=10000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.eval_on_selector_all("#ans-ko .w", "es => es.map(e => e.textContent + ':' + e.className)")[0] == "발밑:w w-unknown", "split: the second sentence shows the merged word too")
    ctx.close()


def test_design_shots(browser, base, info, admin, errors):
    """Calm-with-gradients design: screenshots in light and dark (~/.tmp/malmun-shots/design-web-*.png) plus a few style checks."""
    shots = os.path.expanduser("~/.tmp/malmun-shots")
    os.makedirs(shots, exist_ok=True)
    admin("/admin/sentences", "POST", {"sentences": [{"id": "designchat", "lemma": "고르다", "ko": POPUP_KO, "en": "popup sentence", "lemmas": ["책", "고르다", "달", "별", "의자"], "voice": "Leda"}]})
    for scheme in ("light", "dark"):
        vp = {"width": 390, "height": 844}
        # home + spelling + stats + words (real fixture data)
        ctx = new_context(browser, base, info, viewport=vp)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        page.goto(base + "#home")
        page.wait_for_selector("#home-modes .mode-row")
        page.wait_for_function("!document.getElementById('screen-home').textContent.includes('Loading')", timeout=15000)
        check(page.locator("#today-card").count() == 1 and page.locator(".mr-icon").count() == 3 and page.locator(".home-today .chip").count() == 3, f"design ({scheme}): home has the today card, icon tiles and three numbers")
        bg = page.evaluate("getComputedStyle(document.documentElement).backgroundImage")
        check("linear-gradient" in bg, f"design ({scheme}): the page background is a gradient")
        page.screenshot(path=f"{shots}/design-web-{scheme}-home.png")
        page.click('#home-modes [data-mode="spelling"]')
        page.wait_for_selector("#typed", timeout=20000)
        page.screenshot(path=f"{shots}/design-web-{scheme}-spelling.png")
        page.fill("#typed", "ㅁㅁㅁ")
        page.click("#check")
        page.wait_for_selector("#answer-panel")
        page.screenshot(path=f"{shots}/design-web-{scheme}-spelling-answer.png")
        page.goto(base + "#stats")
        page.wait_for_selector("#tiles")
        page.screenshot(path=f"{shots}/design-web-{scheme}-stats.png")
        page.goto(base + "#words")
        page.wait_for_selector("#words-list .word-row", timeout=15000)
        page.screenshot(path=f"{shots}/design-web-{scheme}-words.png")
        ctx.close()
        # listening question / answer / popup / chat
        ctx = popup_context(browser, base, info, viewport=vp, sid="designchat")
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        page.wait_for_selector("#show", timeout=20000)
        check(page.locator(".play").count() == 1, f"design ({scheme}): listening question has the gradient Play tile")
        page.screenshot(path=f"{shots}/design-web-{scheme}-listening.png")
        page.click("#show")
        page.wait_for_selector("#ans-ko .w")
        check(page.locator("#ans-ko .w[data-target]").count() == 1, f"design ({scheme}): the target word is marked in the sentence")
        page.screenshot(path=f"{shots}/design-web-{scheme}-answer.png")
        b = word_box(page, "책")
        page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
        page.wait_for_selector("#word-card .wc-ask")
        page.screenshot(path=f"{shots}/design-web-{scheme}-word-popup.png")
        page.click("#word-card .wc-ask")
        page.wait_for_selector("#chat .chat-md")
        page.wait_for_function("document.querySelector('#chat-send').textContent === 'Send'", timeout=15000)
        page.screenshot(path=f"{shots}/design-web-{scheme}-chat.png")
        ctx.close()


def test_senses(browser, base, info, admin, errors):
    """A variant (one meaning of a word learned on its own): Words row, 'Meaning here' line, popup title and link. Old data without the fields still shows."""
    shots = os.path.expanduser("~/.tmp/malmun-shots")
    os.makedirs(shots, exist_ok=True)
    now = int(time.time() * 1000)
    key = "사과#kr15830.1"
    cors = {"Access-Control-Allow-Origin": "*"}
    variant = fake_word(key, "apology", [("spelling", 0, None), ("listening", 0, None)], pos=2, eta=0, eta_day="2026-12-24")
    variant.update({"base": "사과", "sense_gloss": "apology"})
    plain = fake_word("사과", "apple; apology", [("spelling", 2, now + 86400e3), ("listening", 1, now - 1000)], servable=9)
    fake = {"now": now, "day": "2026-12-24", "new_per_day": 10, "new_limit": 10, "new_left": 4,
            "counts": {"studying": 1, "next": 1, "waiting": 0, "problems": 0, "learning_in_vocab": 2}, "studying": [plain], "next": [variant], "waiting": [], "problems": []}
    ko = "그는 사과를 했다"
    a = ko.index("사과를")
    card = {"id": key + ":listening", "kind": "listening", "lemma": key, "state": 2, "due": 0, "stability": 5, "reps": 3, "lapses": 0, "isNew": False,
            "preview": {"again": {"state": 2, "due": 0, "in": 60000, "stability": 1}, "good": {"state": 2, "due": 0, "in": 86400000, "stability": 1}},
            "prompt": {"sentenceId": "sense1", "audioUrl": "/audio/sa1", "ko": ko, "en": "He apologised.", "lemma": key, "word": "apologise", "sense": "apology",
                       "segs": [[a, a + 3, key]],
                       "words": {key: {"en": "apology", "base": "사과", "state": "learning", "hanja": [], "meanings": [{"g": "apology", "p": "n.", "d": ["Saying sorry."]}]}}}}
    for scheme in ("light", "dark"):
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        page.goto(base + "#home")
        page.wait_for_selector("#home-modes .mode-row")
        page.route("**/words", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(fake), headers=cors))
        page.click('#screen-home a[href="#words"]')
        page.wait_for_selector("#words-list .word-row")
        row = page.locator(f'.word-row[data-lemma="{key}"]')
        row.locator(".word-main").click()
        txt = row.inner_text()
        check("사과" in txt and "#kr" not in txt and "(apology)" in txt and "separate meaning of 사과: apology" in txt, f"variant row shows the base word and its separate meaning: {txt!r}")
        check("separate meaning" not in page.inner_text('.word-row[data-lemma="사과"]'), "an ordinary row has no separate-meaning line")
        page.screenshot(path=f"{shots}/senses-web-{scheme}-words.png")
        ctx.close()
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})

        def serve(route):
            data = route.fetch().json()
            data["cards"] = [json.loads(json.dumps(card))]
            route.fulfill(status=200, content_type="application/json", body=json.dumps(data))

        ctx.route("**/sync/batch**", serve)
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        page.wait_for_selector("#show", timeout=20000)
        page.click("#show")
        page.wait_for_selector("#ans-ko .w")
        check(page.inner_text("#ans-word") == "사과 · apologise" and page.inner_text("#ans-sense") == "Meaning here: apology", "answer shows the base word and the meaning of this sentence")
        page.screenshot(path=f"{shots}/senses-web-{scheme}-answer.png")
        b = word_box(page, key)
        page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
        page.wait_for_selector("#word-card")
        check(page.inner_text("#word-card .wc-lemma") == "사과" and "separate meaning: apology" in page.inner_text("#word-card .wc-head"), "popup title is the base word with the meaning")
        check(page.get_attribute("#word-card a.wc-dict", "href").endswith("#w=%EC%82%AC%EA%B3%BC"), "popup dictionary link has no #sense")
        page.screenshot(path=f"{shots}/senses-web-{scheme}-popup.png")
        ctx.close()
    # old data: a listening prompt with no sense and a words row with no base
    old = json.loads(json.dumps(card))
    for k in ("sense",): old["prompt"].pop(k)
    old["lemma"] = old["prompt"]["lemma"] = "사과"
    old["prompt"]["segs"] = [[a, a + 3, "사과"]]
    old["prompt"]["words"] = {"사과": {"en": "apple", "state": "learning", "hanja": []}}
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    ctx.route("**/sync/batch**", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({**r.fetch().json(), "cards": [old]})))
    page = open_app(ctx, base, errors)
    page.wait_for_selector("#show", timeout=20000)
    page.click("#show")
    page.wait_for_selector("#ans-ko .w")
    check(page.inner_text("#ans-word") == "사과 · apologise" and page.locator("#ans-sense").count() == 0, "old prompt without sense: no Meaning line")
    ctx.close()


def test_word_delete(browser, base, info, admin, errors):
    """Delete a word from its Words row: the confirm names the word and what is lost, No does nothing, Yes deletes (vocab API, cards, sentences),
    a failing vocab API leaves it, offline says so, queued changes for it are dropped. Runs against the local Worker with throwaway words."""
    shots = os.path.expanduser("~/.agents/tasks/malmun-delete-words/shots")
    os.makedirs(shots, exist_ok=True)
    ctl, api, atok = info["ctl"], info["api"], info["apiToken"]
    q = urllib.parse.quote
    audio = (DOCS / "tests" / "silent.mp3").read_bytes()

    def put_audio(sid):
        req = urllib.request.Request(f"{api}/admin/audio/{sid}", method="PUT", data=audio, headers={"Authorization": f"Bearer {atok}", "Content-Type": "audio/mpeg"})
        urllib.request.urlopen(req).read()

    def make(lemma, english, sentence):
        admin("/admin/words", "POST", {"words": [{"lemma": lemma, "english": english, "deck": "delete-test"}]})
        admin("/admin/sentences", "POST", {"sentences": [{"id": sentence, "lemma": lemma, "ko": f"{lemma} 문장", "en": "sentence", "lemmas": [lemma, "나"], "voice": "Leda"}]})
        put_audio(sentence)
        urllib.request.urlopen(f"{ctl}/vocab-set/{q(lemma)}/learning").read()
        t = int(time.time() * 1000) - 2 * 86400000
        admin("/sync/reviews", "POST", {"events": [{"id": f"del-{sentence}-{i}", "cardId": f"{lemma}:spelling", "at": t + i * 660000, "rating": 3} for i in range(2)]})

    make("지울것", "to be deleted", "del1")
    make("지울둘", "second throwaway", "del2")
    admin("/admin/vocab-refresh", "POST")
    vocab_deletes = lambda: [c for c in get_json(ctl + "/vocab-calls") if c["method"] == "DELETE"]
    for scheme in ("dark", "light"):
        lemma = "지울것" if scheme == "dark" else "지울셋"
        if scheme == "light":
            make(lemma, "third throwaway", "del3")
            admin("/admin/vocab-refresh", "POST")
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        reqs = []
        page.on("request", lambda r: reqs.append(r.method + " " + urllib.parse.unquote(r.url.split("/", 3)[3])) if r.method == "DELETE" else None)
        page.goto(base + "#words")
        page.wait_for_selector(f'.word-row[data-lemma="{lemma}"]')
        sel = f'.word-row[data-lemma="{lemma}"]'
        page.click(f"{sel} .word-main")
        check(page.is_visible(f"{sel} .word-delete"), f"the open row has a Delete button ({scheme})")
        page.click(f"{sel} .word-delete")
        page.wait_for_selector("#word-delete-confirm")
        text = page.inner_text("#word-delete-confirm")
        check(lemma in text and "2 cards" in text and "2 reviews" in text and "1 sentence with audio" in text and "removed from your vocabulary" in text and "can't be undone" in text,
              f"the confirm names the word and what is lost: {text!r}")
        page.screenshot(path=f"{shots}/web-delete-confirm-{scheme}.png")
        page.click("#word-delete-no")
        check(page.locator("#word-delete-confirm").count() == 0 and not reqs and page.locator(sel).count() == 1, "No closes the confirm and sends nothing")
        check(any(w["lemma"] == lemma for k in ("studying", "next", "waiting", "problems") for w in admin("/words")[k]), "the word is still on the server after No")
        if scheme == "dark":
            # a failing vocab API: the word stays, the message says why
            urllib.request.urlopen(f"{ctl}/vocab-fail-delete/on").read()
            page.click(f"{sel} .word-delete")
            page.wait_for_selector("#word-delete-yes")
            page.click("#word-delete-yes")
            page.wait_for_function("document.getElementById('toast').textContent.includes('vocab API')", timeout=8000)
            check(page.locator(sel).count() == 1 and page.is_enabled("#word-delete-yes"), "a failing vocab API leaves the word and the confirm open for another try")
            urllib.request.urlopen(f"{ctl}/vocab-fail-delete/off").read()
            page.click("#word-delete-no")
            # offline: the confirm cannot even open
            page.route("**/words/**", lambda r: r.abort())
            page.click(f"{sel} .word-delete")
            page.wait_for_function("document.getElementById('toast').textContent.includes('online')", timeout=8000)
            check(page.locator("#word-delete-confirm").count() == 0, "offline: Delete says you need to be online and opens no confirm")
            page.unroute("**/words/**")
            # a queued change for the word is dropped when it is deleted
            page.evaluate("""async () => { const off = await import('./offline.js'); off.S.ops.push({type: 'state', lemma: '지울것', status: 'learning', at: 1});
              off.S.events.push({id: 'x1', cardId: '지울것:spelling', at: 1, rating: 3}); off.save(); }""")
        page.click(f"{sel} .word-delete")
        page.wait_for_selector("#word-delete-yes")
        page.click("#word-delete-yes")
        page.wait_for_selector(sel, state="detached", timeout=15000)
        check(f"DELETE words/{lemma}" in reqs, f"Yes sends DELETE for the word {reqs}")
        check(any(c["path"] == f"/words/{lemma}" and c["body"]["source"] == "korean-srs" for c in vocab_deletes()), "the vocab API got the delete")
        check(not any(w["lemma"] == lemma for k in ("studying", "next", "waiting", "problems") for w in admin("/words")[k]), "the server no longer lists the word")
        check(not any(c["lemma"] == lemma for c in batch_cards(admin)), "its cards are out of the study batch")
        if scheme == "dark":
            left = page.evaluate("""async () => { const off = await import('./offline.js'); return [off.S.ops.filter(o => o.lemma === '지울것').length, off.S.events.filter(e => e.cardId.startsWith('지울것:')).length]; }""")
            check(left == [0, 0], f"queued change and answer for the deleted word are dropped {left}")
            check(page.locator('.word-row[data-lemma="지울둘"]').count() == 1, "other words stay")
        page.screenshot(path=f"{shots}/web-delete-done-{scheme}.png")
        ctx.close()


def test_priority(browser, base, info, admin, errors):
    """Learning-word priority: the Words page shows it (badge, sort, bands, one-tap control), the word popup shows the control after adding a word,
    and everything is hidden for a vocab API without priorities. Only the FAKE vocab API is written."""
    ctl = info["ctl"]
    os.makedirs(SHOTS, exist_ok=True)
    get_json(ctl + "/vocab-no-priority/off")
    get_json(ctl + "/vocab-reset", method="POST", body={})
    for lemma in ("삽", "고르다", "파다"):
        get_json(ctl + "/vocab-set/" + urllib.parse.quote(lemma) + "/learning")
    get_json(ctl + "/vocab-priority/" + urllib.parse.quote("삽") + "/9")
    get_json(ctl + "/vocab-priority/" + urllib.parse.quote("파다") + "/2")
    admin("/admin/vocab-refresh", "POST", {})
    puts = lambda: [c for c in get_json(ctl + "/vocab-calls") if c["method"] in ("PUT", "DELETE") and "/priority" in c["path"]]
    for scheme in ("light", "dark"):
        for lemma, n in (("삽", 9), ("파다", 2), ("고르다", 5)):  # (the same start in both colour schemes)
            get_json(ctl + "/vocab-priority/" + urllib.parse.quote(lemma) + f"/{n}" + ("/auto" if lemma == "고르다" else ""))
        admin("/admin/vocab-refresh", "POST", {})
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.emulate_media(color_scheme=scheme)
        page.goto(base + "#words")
        page.wait_for_selector("#words-list .word-row", timeout=15000)
        badge = lambda lemma: page.inner_text(f'.word-row[data-lemma="{lemma}"] .word-prio')
        check(badge("삽") == "P9" and badge("파다") == "P2" and badge("고르다") == "P5", f"priority ({scheme}): every learning row shows its priority")
        check(page.locator("#words-prio-bar").count() == 1, f"priority ({scheme}): sort and band chips are shown")
        page.click("#words-sort-prio")
        order = page.eval_on_selector_all("#words-list .word-row", "es => es.map(e => e.dataset.lemma)")
        check(order[0] == "삽" and order.index("고르다") < order.index("파다"), f"priority ({scheme}): sort puts the highest first {order}")
        page.click('[data-band="high"]')
        check(page.eval_on_selector_all("#words-list .word-row", "es => es.map(e => e.dataset.lemma)") == ["삽"], f"priority ({scheme}): the High band shows only 삽")
        page.click('[data-band="high"]')
        page.click('.word-row[data-lemma="파다"] .word-main')
        ctrl = '.word-row[data-lemma="파다"] .prio'
        check(page.inner_text(ctrl + " .prio-label") == "Priority 2" and page.locator(ctrl + " .prio-auto").count() == 0 and page.locator(ctrl + " .prio-reset").count() == 1,
              f"priority ({scheme}): a user value has no auto label and offers Auto")
        page.click('.word-row[data-lemma="고르다"] .word-main')
        check("auto" in page.inner_text('.word-row[data-lemma="고르다"] .prio-label'), f"priority ({scheme}): the default is labelled auto")
        if scheme == "light":
            page.screenshot(path=f"{SHOTS}/priority-web-words.png", full_page=True)
        page.click(ctrl + ' [data-n="7"]')
        page.wait_for_function("document.querySelector('.word-row[data-lemma=\"파다\"] .word-prio').textContent === 'P7'")
        check(any(c["method"] == "PUT" and c["path"].startswith("/words/") and c["body"].get("priority") == 7 for c in puts()), f"priority ({scheme}): one tap sent PUT priority 7 {puts()[-1:]}")
        check(page.locator('.word-row[data-lemma="파다"].open').count() == 1, f"priority ({scheme}): the row stays open after a change")
        page.click(ctrl + " .prio-reset")
        page.wait_for_function("document.querySelector('.word-row[data-lemma=\"파다\"] .prio-auto')")
        check(puts()[-1]["method"] == "DELETE", f"priority ({scheme}): Auto sends DELETE")
        # a refused change keeps the old value and says so
        page.route("**/words/*/priority", lambda r: r.fulfill(status=502, content_type="application/json", body='{"error":"The vocab API has no priorities."}', headers={"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "*", "Access-Control-Allow-Headers": "*"}) if r.request.method != "OPTIONS" else r.fulfill(status=204, headers={"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "*", "Access-Control-Allow-Headers": "*"}))
        page.click(ctrl + ' [data-n="3"]')
        page.wait_for_function("!document.getElementById('toast').hidden")
        check("Couldn't change" in page.inner_text("#toast") and page.inner_text(ctrl + " .prio-label").startswith("Priority 5"), f"priority ({scheme}): a failed change shows a short error and keeps the value ({page.inner_text('#toast')!r})")
        page.unroute("**/words/*/priority")
        ctx.close()
    # an old vocab API (no priorities in /words): nothing about priority is shown
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = ctx.new_page()
    def strip(route):
        if route.request.method != "GET": return route.continue_()
        d = route.fetch().json()
        for g in ("studying", "next", "waiting", "problems"):
            for w in d[g]: w.pop("learn_priority", None); w.pop("priority_source", None)
        route.fulfill(status=200, content_type="application/json", body=json.dumps(d), headers={"Access-Control-Allow-Origin": "*"})
    page.route("**/words", strip)
    page.goto(base + "#words")
    page.wait_for_selector("#words-list .word-row", timeout=15000)
    page.click("#words-list .word-main >> nth=0")
    check(page.locator(".word-prio, .prio, #words-prio-bar").count() == 0, "priority: an old vocab API shows no priority badge, control or sort")
    ctx.close()

    # Adding a word from the word popup (Learning): the control appears next to the answer, default labelled auto, one tap changes it
    get_json(ctl + "/vocab-set/" + urllib.parse.quote("별") + "/unknown")
    admin("/admin/vocab-refresh", "POST", {})
    for scheme in ("light", "dark"):
        ctx = popup_context(browser, base, info, viewport={"width": 420, "height": 800})
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        page.wait_for_selector("#show", timeout=20000)
        page.click("#show")
        page.wait_for_selector("#ans-ko .w")
        b = word_box(page, "별")
        page.mouse.move((b["l"] + b["r"]) / 2, (b["t"] + b["b"]) / 2)
        page.wait_for_selector("#word-card")
        check(page.locator("#word-card .prio").count() == 0, f"priority add ({scheme}): no control before the word is added")
        page.click('#word-card [data-status="learning"]')
        page.wait_for_selector("#word-card .prio")
        check(page.inner_text("#word-card .prio-label").startswith("Priority 5") and "auto" in page.inner_text("#word-card .prio-label") and page.locator("#word-card .prio-chip").count() == 10,
              f"priority add ({scheme}): the default (5, auto) and ten chips appear after adding")
        check(page.get_attribute('#word-card [data-status="learning"]', "aria-pressed") == "true", f"priority add ({scheme}): adding took one tap and never waited for the control")
        page.screenshot(path=f"{SHOTS}/priority-web-add.png" if scheme == "light" else f"{SHOTS}/priority-web-add-dark.png")
        page.click('#word-card .prio-chip[data-n="8"]')
        page.wait_for_function("document.querySelector('#word-card .prio-label')?.textContent === 'Priority 8'")
        check(any(c["method"] == "PUT" and c["path"].startswith("/words/") and c["body"].get("priority") == 8 for c in puts()), f"priority add ({scheme}): tapping 8 sent PUT priority 8")
        # an old vocab API answers the state change without a priority: no control
        page.route("**/words/*/state", lambda r: r.fulfill(status=200, content_type="application/json", headers={"Access-Control-Allow-Origin": "*"},
                   body=json.dumps({"lemma": "별", "status": "learning", "applied": True, "state": "learning", "delay": None, "priority": None, "priority_source": None})))
        page.click('#word-card [data-status="unknown"]')
        page.click('#word-card [data-status="learning"]')
        page.wait_for_timeout(600)
        check(page.locator("#word-card .prio").count() == 0, f"priority add ({scheme}): no control when the vocab API sends no priority")
        ctx.close()
        get_json(ctl + "/vocab-set/" + urllib.parse.quote("별") + "/unknown")
        admin("/admin/vocab-refresh", "POST", {})


def test_wordsheet(browser, base, info, admin, errors):
    """The word popup on a checked spelling card (the answer, and a typed real word), the priority row, and "Learn this meaning" / Stop studying.
    The Worker is the local fixture with a FAKE vocab API and a fake korean-dict (삽, 삼, 삽질 are words there; nothing else is). Nothing real is written."""
    ctl = info["ctl"]
    os.makedirs(SHOTS, exist_ok=True)
    q = urllib.parse.quote
    get_json(ctl + "/vocab-no-priority/off")
    get_json(ctl + "/vocab-fail-put/off")
    get_json(ctl + "/vocab-reset", method="POST", body={})
    get_json(ctl + "/vocab-set/" + q("삽") + "/learning")
    get_json(ctl + "/vocab-priority/" + q("삽") + "/5/auto")
    get_json(ctl + "/vocab-set/" + q("삼") + "/unknown")
    admin("/admin/vocab-refresh", "POST", {})
    calls = lambda: get_json(ctl + "/vocab-calls")
    vput = lambda: [c for c in calls() if c["method"] == "PUT" and c["path"].startswith("/variants/")]
    wput = lambda: [c for c in calls() if c["method"] == "PUT" and c["path"].startswith("/words/")]

    def until(page, fn, tries=60):
        """True once fn() is true (answers are sent to the vocab API in the background)."""
        for _ in range(tries):
            if fn(): return True
            page.wait_for_timeout(100)
        return fn()

    def answer(page, typed):
        page.wait_for_selector("#typed", timeout=20000)
        type_and_check(page, typed)

    seen_keys = []
    for scheme in ("light", "dark"):
        if seen_keys:  # the second colour scheme starts with the meaning not studied (stopped through the Worker like the Stop button does)
            admin(f"/words/{q('삽#' + seen_keys[-1])}/state", "POST", {"status": "unknown"})
        start_prio = 5 if not seen_keys else 7  # (a stopped meaning keeps its own priority in the vocab API)
        get_json(ctl + "/vocab-reset", method="POST", body={})
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        mock_batch(ctx, {"cards": [spelling_card("삽", "shovel", "삽")]})
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        shot = lambda name: page.screenshot(path=f"{SHOTS}/wordsheet-web-{scheme}-{name}.png")
        # --- correct answer: the answer is tappable and opens the same popup as on listening cards
        answer(page, "삽")
        check("Correct" in page.inner_text("#verdict") and page.locator("#diff-answer.w.tap").count() == 1, f"wordsheet ({scheme}): the correct answer is a tappable word")
        check("meaning" in page.inner_text("#ap-hint"), f"wordsheet ({scheme}): a small line says to tap it")
        page.click("#diff-answer")
        page.wait_for_selector("#word-card .wc-meaning")
        page.wait_for_function("document.querySelectorAll('#word-card .wc-meaning').length === 2")
        card = page.inner_text("#word-card")
        check("shovel" in card and "shovelful" in card and "A tool for digging" in card and "鍤" in card, f"wordsheet ({scheme}): the popup has the dictionary meanings, definitions and origin {card!r}")
        check(page.locator("#word-card .wc-ask").count() == 0, f"wordsheet ({scheme}): no Ask AI on a spelling answer (there is no sentence)")
        check(page.locator("#word-card [data-status]").count() == 3 and page.get_attribute('#word-card [data-status="learning"]', "aria-pressed") == "true", f"wordsheet ({scheme}): Known / Learning / Unknown with the current state pressed")
        check(page.get_attribute("#word-card .wc-dict", "href").endswith("#w=%EC%82%BD"), f"wordsheet ({scheme}): the Dictionary link")
        shot("answer-popup")
        # --- the permanent priority row of a learning word
        check(page.inner_text("#word-card .prio-label").startswith("Priority 5") and "auto" in page.inner_text("#word-card .prio-label") and page.locator("#word-card .prio-chip").count() == 0,
              f"wordsheet ({scheme}): a learning word has its Priority row (auto), chips closed")
        page.click("#word-card .prio-change")
        check(page.locator("#word-card .prio-chip").count() == 10, f"wordsheet ({scheme}): Change shows the ten chips")
        shot("priority-row")
        page.click('#word-card .prio-chip[data-n="8"]')
        page.wait_for_function("document.querySelector('#word-card .prio-label')?.textContent.startsWith('Priority 8')")
        check(any(c["path"] == "/words/삽/priority" and c["body"].get("priority") == 8 for c in calls() if c["method"] == "PUT"), f"wordsheet ({scheme}): one tap sent PUT priority 8")
        page.click("#word-card .prio-reset")
        page.wait_for_function("document.querySelector('#word-card .prio-label')?.textContent.startsWith('Priority 5')")
        check(any(c["method"] == "DELETE" and c["path"] == "/words/삽/priority" for c in calls()), f"wordsheet ({scheme}): Auto resets it")
        # --- state buttons work as on listening cards
        page.click('#word-card [data-status="known"]')
        page.wait_for_function("document.querySelector('#word-card .prio') === null")
        check(until(page, lambda: any(c["path"] == "/words/삽" and c["body"].get("status") == "known" for c in wput())), f"wordsheet ({scheme}): Known was sent to the vocab API")
        page.click('#word-card [data-status="learning"]')
        page.wait_for_selector("#word-card .prio")
        check(page.locator("#word-card .prio-label").count() == 1, f"wordsheet ({scheme}): Learning brings the priority row back")
        # --- Learn this meaning (the second meaning)
        li = "#word-card .wc-meaning >> nth=1"
        check(page.locator("#word-card .wc-learn").count() == 2, f"wordsheet ({scheme}): every meaning not yet studied has Learn this meaning")
        get_json(ctl + "/vocab-reset", method="POST", body={})
        page.click(li + " >> .wc-learn")
        page.wait_for_selector(li + " >> .wc-studied")
        puts = vput()
        if not seen_keys:
            check(len(puts) == 1 and puts[0]["path"].startswith("/variants/삽/c") and puts[0]["body"]["gloss"] == "shovelful" and puts[0]["body"]["custom"] == 1 and puts[0]["body"]["source"] == "korean-srs" and puts[0]["body"]["status"] == "learning" and "priority" not in puts[0]["body"],
                  f"wordsheet ({scheme}): one PUT /variants/삽/<sense> like korean-dict's {puts}")
        else:  # the same meaning again (stopped before): the same variant is set to learning, not a second one
            check(len(puts) == 1 and puts[0]["path"] == f"/variants/삽/{seen_keys[-1]}" and puts[0]["body"]["status"] == "learning" and "gloss" not in puts[0]["body"],
                  f"wordsheet ({scheme}): learning a stopped meaning again re-activates its variant {puts}")
        check(page.inner_text(li + " >> .wc-studied") == f"Learning · Priority {start_prio}" and "next sync" in page.inner_text(li + " >> .wc-learn-note") and page.locator(li + " >> .wc-learn").count() == 0,
              f"wordsheet ({scheme}): the meaning shows Learning · Priority {start_prio} and says when sentences come ({page.inner_text(li)!r})")
        shot("learn-meaning")
        key = puts[0]["path"].split("/")[-1]
        page.click(li + " >> .wc-prio-change")
        n = 7 if scheme == "light" else 9
        page.click(li + f" >> .prio-chip[data-n=\"{n}\"]")
        page.wait_for_function(f"document.querySelector('#word-card .wc-meaning:nth-child(2) .wc-studied')?.textContent === 'Learning · Priority {n}'")
        check(until(page, lambda: any(c["path"] == f"/variants/삽/{key}" and c["body"].get("priority") == n for c in vput())), f"wordsheet ({scheme}): the meaning's own priority goes to PUT /variants")
        check(page.locator(li + " >> .prio-reset").count() == 0, f"wordsheet ({scheme}): a meaning has no Auto reset")
        # --- Stop studying: a confirmation first
        page.click(li + " >> .wc-stop")
        check("Stop studying “shovelful”?" in page.inner_text(li + " >> .wc-stop-confirm"), f"wordsheet ({scheme}): Stop studying asks first")
        page.click(li + " >> .wc-stop-no")
        check(page.locator(li + " >> .wc-stop-confirm").count() == 0 and page.locator(li + " >> .wc-studied").count() == 1, f"wordsheet ({scheme}): Cancel keeps it")
        page.click(li + " >> .wc-stop")
        page.click(li + " >> .wc-stop-yes")
        page.wait_for_selector(li + " >> .wc-learn")
        check(until(page, lambda: any(c["path"] == f"/variants/삽/{key}" and c["body"].get("status") == "unknown" for c in vput())), f"wordsheet ({scheme}): stopping sent status unknown (not a delete)")
        check(not any(c["method"] == "DELETE" for c in calls()), f"wordsheet ({scheme}): nothing was deleted, so it can be learned again")
        # --- a failing vocab API: a message, nothing changes
        get_json(ctl + "/vocab-fail-put/on")
        page.click(li + " >> .wc-learn")
        page.wait_for_selector(li + " >> .wc-learn-note")
        check("nothing changed" in page.inner_text(li + " >> .wc-learn-note") and page.locator(li + " >> .wc-learn").count() == 1 and page.locator(li + " >> .wc-studied").count() == 0,
              f"wordsheet ({scheme}): a failed Learn says so and stays a button ({page.inner_text(li)!r})")
        get_json(ctl + "/vocab-fail-put/off")
        page.click(li + " >> .wc-learn")
        page.wait_for_selector(li + " >> .wc-studied")
        check(page.locator(li + " >> .wc-studied").count() == 1, f"wordsheet ({scheme}): Learn again works (same variant: {len(set(c['path'] for c in vput() if c['body'].get('gloss')))} path)")
        seen_keys.append(key)
        ctx.close()

        # --- a wrong answer: the typed text is tappable only when it is a real word
        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        mock_batch(ctx, {"cards": [spelling_card("삽", "shovel", "삽")]})
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        answer(page, "삼")
        check("Not quite" in page.inner_text("#verdict"), f"wordsheet ({scheme}): a wrong answer page")
        page.wait_for_selector("#diff-typed.w.tap", timeout=10000)
        page.click("#diff-typed")
        page.wait_for_selector("#word-card .wc-meaning")
        check(page.inner_text("#word-card .wc-lemma") == "삼" and "three" in page.inner_text("#word-card") and page.locator("#word-card .prio").count() == 0,
              f"wordsheet ({scheme}): tapping a typed real word opens its popup (삼: three, not learning so no priority)")
        shot("typed-word-popup")
        page.click('#word-card [data-status="learning"]')
        page.wait_for_selector("#word-card .prio")
        check(until(page, lambda: any(c["path"] == "/words/삼" and c["body"].get("status") == "learning" for c in wput())), f"wordsheet ({scheme}): a typed word can be marked Learning")
        page.click('#word-card [data-status="unknown"]')
        page.mouse.click(5, 5)
        page.wait_for_selector("#word-card", state="detached")
        page.click("#diff-answer")
        page.wait_for_selector("#word-card .wc-meaning")
        check(page.inner_text("#word-card .wc-lemma") == "삽", f"wordsheet ({scheme}): the answer still opens its own popup")
        page.keyboard.press("h")  # (the popup covers the button; the key does the same)
        page.wait_for_selector("#typed")
        check(page.locator("#word-card").count() == 0, f"wordsheet ({scheme}): Hide answer closes the popup")
        ctx.close()

        ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
        mock_batch(ctx, {"cards": [spelling_card("삽", "shovel", "삽")]})
        page = open_app(ctx, base, errors)
        page.emulate_media(color_scheme=scheme)
        answer(page, "샵샵샵")
        page.wait_for_timeout(800)
        check(page.locator("#diff-typed.tap").count() == 0 and page.locator("#diff-typed.w").count() == 0, f"wordsheet ({scheme}): a typed non-word is plain text")
        page.click("#diff-typed")
        page.wait_for_timeout(300)
        check(page.locator("#word-card").count() == 0, f"wordsheet ({scheme}): tapping a non-word does nothing")
        ctx.close()

    # --- offline / failing info route: the answer still opens a popup, with the state buttons and no Learn buttons
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    mock_batch(ctx, {"cards": [spelling_card("삽", "shovel", "삽")]})
    ctx.route("**/words/*/info", lambda r: r.abort())
    page = open_app(ctx, base, errors)
    answer(page, "삽")
    page.click("#diff-answer")
    page.wait_for_selector("#word-card")
    check("No meaning found" in page.inner_text("#word-card") and page.locator("#word-card [data-status]").count() == 3 and page.locator("#word-card .wc-learn").count() == 0,
          f"wordsheet: without the info route the popup shows 'No meaning found' and the state buttons, no Learn buttons ({page.inner_text('#word-card')!r})")
    ctx.close()

    # --- the Words page: Learn buttons per meaning of an open row; a variant row has the priority control (no Auto)
    vkey = seen_keys[-1]  # (the meaning made above is learning again)
    admin("/admin/words", "POST", {"words": [{"lemma": f"삽#{vkey}", "english": "shovelful", "base": "삽", "sense": vkey, "sense_gloss": "shovelful", "deck": "fixture"}]})
    admin("/admin/vocab-refresh", "POST", {})
    ctx = new_context(browser, base, info, viewport={"width": 390, "height": 844})
    page = open_app(ctx, base, errors)
    page.goto(base + "#words")
    page.wait_for_selector('#words-list .word-row[data-lemma="삽"]', timeout=15000)
    page.click('.word-row[data-lemma="삽"] .word-main')
    page.wait_for_selector('.word-row[data-lemma="삽"] .word-meaning-line', timeout=10000)
    lines = page.eval_on_selector_all('.word-row[data-lemma="삽"] .word-meaning-line', "es => es.map(e => [e.dataset.gloss, !!e.querySelector('.wc-learn'), !!e.querySelector('.wc-studied')])")
    check(lines == [["shovel", True, False], ["shovelful", False, True]], f"words page: each meaning of a word with several has Learn this meaning or Learning {lines}")
    page.screenshot(path=f"{SHOTS}/wordsheet-web-words-senses.png", full_page=True)
    page.click('.word-row[data-lemma="삽"] .word-meaning-line >> nth=0 >> .wc-learn')
    page.wait_for_selector('.word-row[data-lemma="삽"] .word-meaning-line >> nth=0 >> .wc-studied')
    check(any(c["body"].get("gloss") == "shovel" for c in vput()), "words page: Learn this meaning on a row made the variant")
    page.click('.word-row[data-lemma="삽"] .word-meaning-line >> nth=0 >> .wc-stop')
    page.click('.word-row[data-lemma="삽"] .word-meaning-line >> nth=0 >> .wc-stop-yes')
    page.wait_for_selector('.word-row[data-lemma="삽"] .word-meaning-line >> nth=0 >> .wc-learn')
    vrow = f'.word-row[data-lemma="삽#{vkey}"]'
    page.wait_for_selector(vrow)
    page.click(vrow + " .word-main")
    check(page.locator(vrow + " .prio").count() == 1 and page.locator(vrow + " .prio-reset").count() == 0, "words page: a variant row has the priority control without Auto")
    ctx.close()


def batch_cards(admin):
    return admin("/sync/batch?limit=200")["cards"]


def second_card_differs(page, first):
    # The Again card comes back after its 1 minute step, so the next card is a different one.
    return page.inner_text("#prompt-en").strip() != first


def KO_ID(ko):
    return ko + ":spelling"


if __name__ == "__main__":
    run()
    print()
    print("ALL PASS" if not failures else f"{len(failures)} FAILED: {failures}")
    sys.exit(1 if failures else 0)
