# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| [OpenCV](https://github.com/opencv/opencv) (submodule `third_party/opencv5`, e4f78fb) | 5.1.0 | image processing in `opencv.wasm`; `native/wasm/opencv/patches/` is applied to a build copy | Apache-2.0, `third_party/opencv5/LICENSE` and `COPYRIGHT` |
| Berkeley SoftFloat (in OpenCV core) | bundled with OpenCV 5.1.0 | `opencv.wasm` | BSD-3-Clause, `third_party/opencv5/modules/core/3rdparty/SoftFloat/COPYING.txt` |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) (in OpenCV) | 3.1.2 | JPEG in `opencv.wasm`. This software is based in part on the work of the Independent JPEG Group | IJG and BSD-3-Clause, `third_party/opencv5/3rdparty/libjpeg-turbo/LICENSE.md` and `README.ijg` |
| [libpng](http://www.libpng.org/) (in OpenCV) | 1.6.57 | PNG in `opencv.wasm` | libpng-2.0, `third_party/opencv5/3rdparty/libpng/LICENSE` |
| [zlib](https://zlib.net/) (in OpenCV) | 1.3.2 | PNG, TIFF and the built-in font in `opencv.wasm` | Zlib, `third_party/opencv5/3rdparty/zlib/LICENSE` |
| [LibTIFF](https://libtiff.gitlab.io/libtiff/) (in OpenCV) | 4.7.2 | TIFF in `opencv.wasm` | libtiff, `third_party/opencv5/3rdparty/libtiff/LICENSE.md` |
| [libwebp](https://chromium.googlesource.com/webm/libwebp) (in OpenCV) | 1.6.0 | WebP in `opencv.wasm` | BSD-3-Clause, `third_party/opencv5/3rdparty/libwebp/COPYING` |
| [OpenJPEG](https://www.openjpeg.org/) (in OpenCV) | 2.5.4 | JPEG 2000 in `opencv.wasm` | BSD-2-Clause, `third_party/opencv5/3rdparty/openjpeg/LICENSE` |
| [HarfBuzz](https://harfbuzz.github.io/) (in OpenCV) | 14.2.1 | `putText` in `opencv.wasm` | Old MIT, `third_party/opencv5/3rdparty/harfbuzz/COPYING` |
| Rubik font (in OpenCV) | bundled with OpenCV 5.1.0 | `putText` in `opencv.wasm` | OFL-1.1, `third_party/opencv5/modules/imgproc/fonts/Rubik_OFL.txt` |
| [KleidiCV](https://gitlab.arm.com/kleidi/kleidicv) (Arm), adapted in `native/wasm/opencv/hal/kleidicv.hpp` | 26.09 | one-channel linear resize in `opencv.wasm` | Apache-2.0, `native/wasm/opencv/hal/LICENSE.KleidiCV.txt` |
| Carotene (NVIDIA, in OpenCV), adapted in `native/wasm/opencv/hal/carotene.hpp` | 0.0.1 | one-channel linear resize and HSV conversion in `opencv.wasm` | BSD-3-Clause, in that file and `third_party/opencv5/hal/carotene/` |
