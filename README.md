# png-squeeze-01 — lossless PNG re-encoder

Re-encodes 8 screenshots (1280x720 RGBA) as the smallest lossless PNGs it can,
for make.fun's "Squeeze screenshots into the smallest PNG" competition.

## Run

```
node main.ts
```

Reads `/input/<id>/image.png` and writes `/output/<id>/image.png` for every
`id` in `/input` (or the directories named by `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`). One 60-second wall budget for the whole set of 8 on
1 CPU / 512 MB; the work is budgeted by fixed iteration counts and fixed
candidate sets, never by the clock, so two runs write byte-identical outputs.

## Method

1. **Colour-type reduction, per instance.** The image is analysed for
   opacity, greyness and distinct colours (at most 256 tracked). A palette
   (colour type 3, transparent entries first so tRNS stays short) when it has
   at most 256 colours, in count order and in luminance order; grey (type 0)
   or grey+alpha (type 4) when every pixel is grey; RGB (type 2) or RGBA
   (type 6) otherwise. A single fully transparent value that no opaque pixel
   uses is keyed by tRNS instead of an alpha channel.
2. **Filter choice, per row.** Each form is tried unfiltered, minimum-sum
   (least signed sum of filtered bytes per row) and fewest-pairs (fewest
   distinct neighbouring byte pairs per row); the smallest by zlib level 6
   (plus its PLTE/tRNS chunks) wins.
3. **Optimal-parsing DEFLATE.** A hash-chain LZ77 matcher (3-byte hash,
   row-stride candidates one to eight rows up, sublen/Pareto breakpoints)
   feeds a shortest-path parse over the breakpoints, with a greedy parse
   supplying the initial Huffman cost model. Length-limited Huffman codes
   (dynamic or fixed per block, whichever is smaller), adaptive block
   splitting by exact bit cost, and a zlib wrapper (Adler-32).

Everything is lossless: every channel of every pixel, including fully
transparent pixels' colours, decodes back exactly.

## Scores (practice set, kit checker)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat | 11,246 | 779.9 |
| i002 | rich | 48,261 | 749.0 |
| i003 | alpha | 98,970 | 721.8 |
| i004 | grey | 104,062 | 705.6 |
| i005 | flat | 15,585 | 776.8 |
| i006 | rich | 170,564 | 719.7 |
| i007 | alpha | 57,245 | 739.7 |
| i008 | grey | 23,193 | 756.5 |

Mean 743.6 points per instance (score 743,625), all 8 answered, deterministic
across two runs. Two freshly drawn generator sets score 746.0 and 755.7 mean,
so the compressor generalises to unseen draws rather than overfitting the
practice set. The house baseline (fixed Paeth, zlib level 9, no colour-type
reduction) scores about 420 mean on the same practice set.

## Files

- `main.ts` — the whole program (Node 22, erasable-syntax TypeScript).
- `LICENSE` — MIT.
- `.makefun/owner.json` — the owner's Solana wallet.

---

Built for the make.fun bounty "Squeeze screenshots into the smallest PNG".
Try make.fun yourself: https://make.fun/r/k6eq9xtw
