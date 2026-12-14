# EzSolver, vendored

Rift's Cloudflare Turnstile tokens come from **[EzSolver](https://github.com/ismoiloffS/EzSolver)** by
[ismoiloff](https://github.com/ismoiloffS). It drives a real Google Chrome through `nodriver`, so no paid API key is
needed and no NopeCHA key is used for Turnstile.

| | |
| --- | --- |
| Upstream commit | `5eefb0043825389d7b93664295803da95328a79b` (2026-10-20, "Merge pull request #6 from mauryan-nks/patch-1") |
| Licence | MIT, `scripts/ezsolver/LICENSE`, kept byte for byte |
| Network | none: it is a local HTTP service on the loopback |

## What is upstream, and what is ours

| File | Who wrote it |
| --- | --- |
| `LICENSE` | upstream, unchanged |
| `service.py` | upstream, unchanged: `POST /solve`, `GET /health`, one persistent Chrome |
| `solver.py` | upstream, with **one local patch** (below) |
| `clientsend.py` | upstream, unchanged (its own example client; Rift does not use it) |
| `README.md` | upstream, unchanged (its own documentation) |
| `rift_solver.py` | **ours**: the stdlib client Rift calls (`health`, `solve`, `token`) with the timeouts |
| `supervise.py` | **ours**: starts the service, waits for `/health`, restarts it, caps the restarts |
| `test_solver.py` | **ours**: the checks for the two files above, on loopback, no browser |

## The one patch to `solver.py`

`start_browser()` now reads `EZ_SOLVER_NO_SANDBOX`:

```python
sandbox=not (_is_root() or _no_sandbox()),
```

Chrome's sandbox needs user namespaces, and a container can be started without them; Chrome then refuses to start with
`No usable sandbox!`. The image sets `EZ_SOLVER_NO_SANDBOX=1`, so the token path works in the shipped container. Set it
to `0` on a host whose kernel allows the sandbox. Nothing else is changed.

## Updating it

1. Take the new commit from upstream.
2. Copy `service.py`, `solver.py`, `clientsend.py`, `LICENSE` and `README.md` over, then re-apply the patch above.
3. Write the new commit here and in `CREDITS.md`.
4. Run `python3 scripts/ezsolver/test_solver.py` (it needs no browser) and one real solve on a host that shows a box.

The `nodriver` version is pinned in `docker/webdl/base.Dockerfile` (`nodriver==0.50.99`), because the service imports it.
