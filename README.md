# Squeeze screenshots into the smallest PNG, 27 November 2026

One program for the make.fun bounty
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/c/png-squeeze-01-run-20261127).

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/brianwang1226/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/brianwang1226/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Run with `node main.ts`. It reads each `/input/<id>/image.png`
(or `$MAKEFUN_INPUT_DIR`) and writes the same image, losslessly, as the
smallest PNG it can to `/output/<id>/image.png`
(or `$MAKEFUN_OUTPUT_DIR`).

How it squeezes, per image:
- all grey → colour type 0 (grey) or 4 (grey+alpha)
- at most 256 colours → colour type 3 (palette) + tRNS when any alpha < 255
- opaque, rich colour → colour type 2 (RGB), dropping the all-255 alpha channel
- otherwise → colour type 6 (RGBA), every pixel exact, transparent colours too

Then four filter plans (all-None, all-Sub, all-Paeth, per-row smallest
sum of absolute signed bytes) are tried, each deflated at level 9 with
both the default and the filtered zlib strategy, keeping whichever is
smallest. No single filter wins on every screenshot, so trying all four
is what pays.

Practice set (kit, scored with the kit's own scorer on 2026-11-27):
score 699,130 vs the house baseline fixed-paeth 1.0.0 at 420,399 — every
instance exact, whole set in ~13 s (budget 60 s). Per-instance bytes:
i001 12,496 · i002 51,852 · i003 107,297 · i004 112,724 · i005 16,553 ·
i006 179,466 · i007 60,935 · i008 24,897.
