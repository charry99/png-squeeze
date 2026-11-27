# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/charry99/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/charry99/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeezes each stored RGBA screenshot into the smallest lossless PNG it can: it screens the exact forms the image can take (palette in several entry orders, grey, grey+alpha, RGB, RGBA, a tRNS-keyed form when one transparent value covers every non-opaque pixel) against the PNG filter choices — each fixed filter, the minimum-sum and fewest-pairs heuristics, and brute force (each row's five filter trials compressed after the 32 KiB written before it) — then deflates the winner three ways (zlib level 9 under two strategies, and an optimal-parse deflate of its own: hash-chain match finding with near-match alternatives, a shortest-path parse under Huffman costs refined over a few iterations, package-merge code lengths, optional block splitting) and keeps the smallest stream. Fixed work per image, no clock read: two runs write the same bytes.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `<input-dir>/<id>/image.png` for every instance id and writes `out/<id>/image.png`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
