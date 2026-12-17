"""Live check of the catalogue mode and the gos-follow mode, against the real primewire.channel pages.

Run it with the browser Python (playwright-captcha + Patchright/Playwright), from the repo root:

    PATH=/tmp/ff:$PATH LD_LIBRARY_PATH=/tmp/gtk/root/usr/lib/x86_64-linux-gnu \
      /tmp/cfvenv/bin/python scripts/browser/test_catalogue.py

Cases:
  1. movie 2003: the page's own search finds The Return of the King (2003), the item page shows its source table, and
     every row's gos link is filled by the page itself.
  2. year 1999: the same search, a year the film does not have. The best name is still returned and its own year is
     printed, so the caller can refuse the rows instead of using the wrong film.
  3. follow: one Voe row's `/links/gos/<key>` page is opened and followed to the host page after its Turnstile.

Each case is its own browser run, so the script can be limited with `--case`.
"""

import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CAPTURE = os.path.join(HERE, "capture.py")
ROOT = os.environ.get("WEB_DL_CATALOGUE_URL", "https://primewire.channel/home")
TITLE = "The Lord of the Rings: The Return of the King"


def run_job(job: dict, timeout_s: int = 240) -> tuple[list[dict], str]:
    """Run one sidecar job and return its NDJSON events and the tail of stderr."""
    began = time.monotonic()
    proc = subprocess.run(
        [sys.executable, CAPTURE],
        input=json.dumps(job) + "\n",
        text=True,
        capture_output=True,
        timeout=timeout_s,
    )
    events: list[dict] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    print(f"    (exit {proc.returncode}, {round(time.monotonic() - began, 1)} s)", flush=True)
    return events, proc.stderr[-1500:]


def pick(events: list[dict], kind: str, stage: str | None = None) -> dict | None:
    for event in events:
        if event.get("type") != kind:
            continue
        if stage is not None and event.get("stage") != stage:
            continue
        return event
    return None


def last_challenge(events: list[dict]) -> dict:
    found: dict = {}
    for event in events:
        if event.get("type") == "challenge":
            found = event
    return found


def case_catalogue(year: int, expect_match: bool) -> dict:
    """Search for the film with one year, then read its item page's source table."""
    job = {
        "url": ROOT,
        "host": "source",
        "timeoutMs": 150_000,
        "catalogue": {"query": TITLE, "year": year, "type": "movie"},
    }
    events, stderr = run_job(job)
    item = pick(events, "catalogue", "item")
    error = pick(events, "catalogue", "error")
    if item is None:
        print(f"FAIL: no catalogue item event for {year}: {error or stderr}", flush=True)
        return {}
    rows = item.get("rows") or []
    filled = [row for row in rows if row.get("href")]
    hosts = []
    for row in rows:
        if row.get("host") and row["host"] not in hosts:
            hosts.append(row["host"])
    print(
        f"    chosen: {item.get('chosenTitle')!r} -> {item.get('chosen')}\n"
        f"    page title: {item.get('pageTitle')!r}\n"
        f"    rows: {len(rows)} total, {len(filled)} with a gos link\n"
        f"    hosts: {', '.join(hosts[:8])}{' …' if len(hosts) > 8 else ''}",
        flush=True,
    )
    if expect_match:
        ok = (
            str(item.get("chosen") or "").startswith("https://primewire.channel/movie/")
            and f"({year})" in str(item.get("pageTitle") or "")
            and len(rows) >= 10
            and len(filled) >= 10
            and "Voe" in hosts
        )
        print(f"    {'PASS' if ok else 'FAIL'}: page route with {len(rows)} source(s)", flush=True)
        return item if ok else {}
    page_year = str(item.get("pageTitle") or "")
    mismatch = f"({year})" not in page_year
    print(
        f"    {'PASS' if mismatch else 'FAIL'}: asked for {year}, the page says "
        f"{item.get('pageTitle')!r}: "
        + ("the year disagrees, so the rows must not be used" if mismatch else "the year agrees, so this proves nothing"),
        flush=True,
    )
    return item if mismatch else {}


def case_follow(item: dict) -> bool:
    """Open one Voe row's gos page and follow it to the host page it redirects to."""
    rows = [row for row in (item.get("rows") or []) if str(row.get("host", "")).lower() == "voe" and row.get("href")]
    if not rows:
        print("FAIL: the item page listed no Voe row with a gos link", flush=True)
        return False
    url = rows[0]["href"]
    print(f"    gos link: {url}", flush=True)
    events, stderr = run_job({"url": url, "host": "source", "timeoutMs": 120_000, "follow": True}, timeout_s=200)
    follow = pick(events, "follow")
    if follow is None:
        print(f"FAIL: no follow event: {stderr}", flush=True)
        return False
    challenge = last_challenge(events)
    host = ""
    try:
        from urllib.parse import urlparse

        host = urlparse(str(follow.get("finalUrl") or "")).hostname or ""
    except Exception:  # noqa: BLE001
        host = ""
    press = challenge.get("press") or ""
    print(
        f"    redirected: {follow.get('redirected')}, final host: {host or '(none)'}, "
        f"challenge {follow.get('challenge')}\n"
        f"    press: {press or '(no press recorded)'}",
        flush=True,
    )
    ok = bool(follow.get("redirected")) and bool(host) and "primewire.channel" not in host
    print(f"    {'PASS' if ok else 'FAIL'}: the gos page reached the host page", flush=True)
    return ok


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=("all", "match", "mismatch", "follow"), default="all")
    args = parser.parse_args()
    failures: list[str] = []
    good_item: dict = {}

    if args.case in ("all", "match"):
        print("case 1: page route, The Return of the King (2003)", flush=True)
        good_item = case_catalogue(2003, expect_match=True)
        if not good_item:
            failures.append("match")

    if args.case in ("all", "mismatch"):
        print("case 2: a year the film does not have (1999)", flush=True)
        if not case_catalogue(1999, expect_match=False):
            failures.append("mismatch")

    if args.case in ("all", "follow"):
        print("case 3: follow one Voe gos link", flush=True)
        if not good_item:
            print("    a Voe gos link comes from case 1: running the search first", flush=True)
            good_item = case_catalogue(2003, expect_match=True)
        if not good_item or not case_follow(good_item):
            failures.append("follow")

    if failures:
        print(f"CATALOGUE FAIL: {', '.join(failures)}", flush=True)
        return 1
    print("CATALOGUE OK", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
