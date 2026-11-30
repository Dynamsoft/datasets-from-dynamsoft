# Python binding benchmark

This runner measures three pip-installable Python readers on the same verified
8,000-image corpus used by the C++ / Linux, JavaScript / WebAssembly and Android
runs. It writes one JSONL record per (image, decoder) and reuses the shared
matching rules in `../score.py`, so the reports are directly comparable.

| Decoder | Package | Version |
| --- | --- | --- |
| `dynamsoft-dbr-python` | `dynamsoft-capture-vision-bundle` | 3.6.5000 (DBR 11.6.50.1028) |
| `zxing-python` | `zxing-cpp` | 3.1.1 |
| `pyzbar-python` | `pyzbar` | 0.1.9 (libzbar 0.10.1 on Windows) |

| Decoder | Correct images | Image accuracy | Symbol recall | Precision | Mean | Median | P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dynamsoft Barcode Reader | 6,701 / 8,000 | 83.76% | 84.96% | 98.88% | 51.88 ms | 26.06 ms | 152.30 ms |
| ZXing-C++ | 3,852 / 8,000 | 48.15% | 49.38% | 98.93% | 14.12 ms | 10.53 ms | 43.57 ms |
| PyZBar | 2,657 / 8,000 | 33.21% | 34.99% | 95.60% | 17.96 ms | 11.32 ms | 65.14 ms |

On the 11 symbologies all three readers share, recall is 94.26% (Dynamsoft),
76.39% (ZXing-C++) and 76.89% (PyZBar) over 5,175 annotated symbols.

## Protocol

* `dataset-by-format/manifest.jsonl` is the only source of images and ground
  truth. Its SHA-256 is checked against `inventory.json` before any decode.
* Each JPEG is loaded once with `cv2.imread` and the same ndarray is passed to
  every reader. `image_load_ns` is recorded separately and never enters the
  decode clock.
* Every reader gets 24 warm-up calls before the measured pass. Decoder order is
  shuffled per image with a seeded PRNG (`20261119`).
* Dynamsoft uses `ReadBarcodes_Default` from `native/config/dynamsoft-preset.json`
  with `BF_ALL`, `expectedBarcodesCount = 0` and one thread per task. ZXing-C++
  uses the same explicit format list as the native runner, `LocalAverage`
  binarizer, `Plain` text mode and `Read` for EAN add-on symbols. The Python
  wheel does not expose `tryHarder` or `maxNumberOfSymbols`; it enables its own
  harder search by default in `read_barcodes`.
* pyzbar calls `pyzbar.decode(image)` once per image with every symbology its
  zbar build ships with. pyzbar exposes no binarizer, rotation, inversion or
  multi-symbol controls, so there is nothing to configure. The BGR array from
  OpenCV goes in unchanged; zbar converts it to 8-bit luminance internally.
* The decode timer covers the reader call and the ndarray-to-SDK input
  conversion it requires. Result matching, JSON serialization and report
  generation are outside the clock.
* `GS1_128` is recovered from ZXing's `]C1` symbology identifier and from pyzbar's
  unpadded GS1 payload. Format names are normalized by `score.normalized_key`,
  which also folds UPC-A / EAN-13, CODE_39 extensions and postal check digits.
* zbar names its own symbologies. The runner maps `I25` to `ITF`, and labels a
  leading-zero EAN-13 that matches the UPC-E expansion pattern as `UPC_E`,
  because zbar reports UPC-E as the expanded EAN-13.

## Run

```sh
python -m pip install -r python/requirements.txt
python python/run_benchmark.py \
  --dataset dataset-by-format \
  --output results/python \
  --license-file licenses/dynamsoft-dbr.txt
```

`DYNAMSOFT_LICENSE_KEY` is accepted instead of `--license-file`. Use
`--resume` to continue an interrupted pass and `--limit N` for a smoke test.
The runner writes `results.jsonl`, `run.json` and `environment.json` into the
output directory; `run.json` stores the SHA-256 of the manifest and the raw
results so a reviewer can detect any post-run edit.

`--decoders` selects a comma-separated subset of `dynamsoft-dbr-python`,
`zxing-python` and `pyzbar-python`. The readers you skip keep the metadata block
from `run.json`, so a new reader can be added to an existing run without decoding
the others again:

```sh
python python/run_benchmark.py --decoders pyzbar-python --resume --output results/python
```

Skipped readers are listed under `reused_decoders` in `run.json`.

## Windows note for pyzbar

The `libzbar-64.dll` in the pyzbar 0.1.9 wheel imports `MSVCR120.dll` (the Visual
C++ 2013 runtime). On a Windows image without that runtime, `import pyzbar`
raises `Could not find module 'libzbar-64.dll'`. Install the
[Visual C++ Redistributable for Visual Studio 2013](https://aka.ms/highdpimfc2013x64enu)
or place `MSVCR120.dll` next to `libzbar-64.dll` in `site-packages/pyzbar/`.

## Score and review

```sh
python python/score.py --run results/python --output review/python/summary.json
python report.py --python-run results/python
```

`review/python/index.html` lists every no-read and incomplete image by reader,
links to the original JPEG, and reports per-symbol recall, precision, shared
format coverage, multi-code results and false positives on the 200
background-only controls.
