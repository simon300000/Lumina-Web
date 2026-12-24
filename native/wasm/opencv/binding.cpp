// SPDX-License-Identifier: AGPL-3.0-only
// Small C ABI over OpenCV 5.1.0 with only the functions Lumina-Layers uses.
//
// Images cross the boundary as cv::Mat handles: the caller creates them with
// lcv_mat, copies pixels through lcv_mat_data and frees them with lcv_mat_free.
// Output arguments are empty handles created by the caller. After every call
// the caller checks lcv_error, which holds what cv2.error would say.

#include <emscripten/emscripten.h>

#include <string>
#include <vector>

#include <opencv2/core.hpp>
#include <opencv2/core/utils/logger.hpp>
#include <opencv2/geometry.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/imgproc.hpp>

using namespace cv;

namespace {

std::string lastError;
bool failed = false;

// Same exception mapping as ERRWRAP2 in OpenCV's Python bindings.
template <typename F> auto guard(F f) -> decltype(f()) {
  failed = false;
  try {
    return f();
  } catch (const cv::Exception &e) {
    lastError = e.what();
  } catch (const std::exception &e) {
    lastError = e.what();
  } catch (...) {
    lastError = "Unknown C++ exception from OpenCV code";
  }
  failed = true;
  return decltype(f())();
}

// Flattens contours to an N x 2 CV_32S matrix plus one length per contour.
void flatten(const std::vector<std::vector<Point>> &contours, Mat &points, Mat &lengths) {
  size_t total = 0;
  for (const auto &c : contours)
    total += c.size();
  points.create((int)total, 2, CV_32S);
  lengths.create((int)contours.size(), 1, CV_32S);
  int row = 0;
  for (size_t i = 0; i < contours.size(); i++) {
    lengths.at<int>((int)i) = (int)contours[i].size();
    for (const Point &p : contours[i]) {
      points.at<int>(row, 0) = p.x;
      points.at<int>(row++, 1) = p.y;
    }
  }
}

std::vector<std::vector<Point>> unflatten(const Mat &points, const Mat &lengths) {
  std::vector<std::vector<Point>> contours((size_t)lengths.total());
  int row = 0;
  for (size_t i = 0; i < contours.size(); i++) {
    const int n = lengths.at<int>((int)i);
    contours[i].reserve((size_t)n);
    for (int j = 0; j < n; j++, row++)
      contours[i].emplace_back(points.at<int>(row, 0), points.at<int>(row, 1));
  }
  return contours;
}

} // namespace

#define API(type) extern "C" EMSCRIPTEN_KEEPALIVE type
#define COLOR double c0, double c1, double c2, double c3
#define COLOR_VALUE Scalar(c0, c1, c2, c3)

API(const char *) lcv_error() { return failed ? lastError.c_str() : nullptr; }

API(Mat *) lcv_mat(int rows, int cols, int depth, int channels) {
  return guard([&] { return new Mat(rows, cols, CV_MAKETYPE(depth, channels)); });
}
API(Mat *) lcv_mat_empty() { return new Mat(); }
API(void) lcv_mat_free(Mat *m) { delete m; }
// Returns the pixel data; info = [rows, cols, depth, channels]. Only continuous data is returned.
API(const uchar *) lcv_mat_data(Mat *m, int *info) {
  return guard([&] {
    if (!m->empty() && !m->isContinuous())
      *m = m->clone();
    info[0] = m->rows;
    info[1] = m->cols;
    info[2] = m->depth();
    info[3] = m->channels();
    return (const uchar *)m->data;
  });
}

// ---- core ----

API(void) lcv_setRNGSeed(int seed) {
  guard([&] { setRNGSeed(seed); });
}
API(double) lcv_kmeans(Mat *data, int k, int criteriaType, int maxCount, double epsilon, int attempts,
                       int flags, Mat *labels, Mat *centers) {
  return guard([&] {
    return kmeans(*data, k, *labels, TermCriteria(criteriaType, maxCount, epsilon), attempts, flags, *centers);
  });
}
API(void) lcv_copyMakeBorder(Mat *src, Mat *dst, int top, int bottom, int left, int right, int borderType, COLOR) {
  guard([&] { copyMakeBorder(*src, *dst, top, bottom, left, right, borderType, COLOR_VALUE); });
}
API(void) lcv_rotate(Mat *src, Mat *dst, int code) {
  guard([&] { rotate(*src, *dst, code); });
}
API(void) lcv_extractChannel(Mat *src, Mat *dst, int channel) {
  guard([&] { extractChannel(*src, *dst, channel); });
}
API(void) lcv_merge(Mat **planes, int count, Mat *dst) {
  guard([&] {
    std::vector<Mat> mv;
    for (int i = 0; i < count; i++)
      mv.push_back(*planes[i]);
    merge(mv, *dst);
  });
}
API(void) lcv_addWeighted(Mat *src1, double alpha, Mat *src2, double beta, double gamma, Mat *dst) {
  guard([&] { addWeighted(*src1, alpha, *src2, beta, gamma, *dst); });
}
API(void) lcv_bitwise_or(Mat *src1, Mat *src2, Mat *dst) {
  guard([&] { bitwise_or(*src1, *src2, *dst); });
}

// ---- imgproc ----

API(void) lcv_cvtColor(Mat *src, Mat *dst, int code) {
  guard([&] { cvtColor(*src, *dst, code); });
}
API(void) lcv_resize(Mat *src, Mat *dst, int width, int height, int interpolation) {
  guard([&] { resize(*src, *dst, Size(width, height), 0, 0, interpolation); });
}
API(void) lcv_bilateralFilter(Mat *src, Mat *dst, int d, double sigmaColor, double sigmaSpace) {
  guard([&] { bilateralFilter(*src, *dst, d, sigmaColor, sigmaSpace); });
}
API(void) lcv_medianBlur(Mat *src, Mat *dst, int ksize) {
  guard([&] { medianBlur(*src, *dst, ksize); });
}
API(void) lcv_GaussianBlur(Mat *src, Mat *dst, int kw, int kh, double sigmaX, double sigmaY, int borderType) {
  guard([&] { GaussianBlur(*src, *dst, Size(kw, kh), sigmaX, sigmaY, borderType); });
}
API(void) lcv_dilate(Mat *src, Mat *dst, Mat *kernel, int iterations) {
  guard([&] { dilate(*src, *dst, *kernel, Point(-1, -1), iterations); });
}
API(void) lcv_erode(Mat *src, Mat *dst, Mat *kernel, int iterations) {
  guard([&] { erode(*src, *dst, *kernel, Point(-1, -1), iterations); });
}
API(void) lcv_Sobel(Mat *src, Mat *dst, int ddepth, int dx, int dy, int ksize) {
  guard([&] { Sobel(*src, *dst, ddepth, dx, dy, ksize); });
}
API(void) lcv_distanceTransform(Mat *src, Mat *dst, int distanceType, int maskSize) {
  guard([&] { distanceTransform(*src, *dst, distanceType, maskSize); });
}
API(void) lcv_watershed(Mat *image, Mat *markers) {
  guard([&] { watershed(*image, *markers); });
}
API(void) lcv_morphologyEx(Mat *src, Mat *dst, int op, Mat *kernel, int iterations) {
  guard([&] { morphologyEx(*src, *dst, op, *kernel, Point(-1, -1), iterations); });
}
API(void) lcv_getStructuringElement(Mat *dst, int shape, int width, int height) {
  guard([&] { *dst = getStructuringElement(shape, Size(width, height)); });
}
API(double) lcv_threshold(Mat *src, Mat *dst, double thresh, double maxval, int type) {
  return guard([&] { return threshold(*src, *dst, thresh, maxval, type); });
}
API(void) lcv_Canny(Mat *src, Mat *dst, double threshold1, double threshold2) {
  guard([&] { Canny(*src, *dst, threshold1, threshold2); });
}
API(int) lcv_connectedComponents(Mat *image, Mat *labels, int connectivity) {
  return guard([&] { return connectedComponents(*image, *labels, connectivity); });
}
API(int) lcv_connectedComponentsWithStats(Mat *image, Mat *labels, Mat *stats, Mat *centroids, int connectivity) {
  return guard([&] { return connectedComponentsWithStats(*image, *labels, *stats, *centroids, connectivity); });
}
// rect = [x, y, width, height]
API(int) lcv_floodFill(Mat *image, int x, int y, COLOR, int flags, int *rect) {
  return guard([&] {
    Rect r;
    const int area = floodFill(*image, Point(x, y), COLOR_VALUE, &r, Scalar(), Scalar(), flags);
    rect[0] = r.x;
    rect[1] = r.y;
    rect[2] = r.width;
    rect[3] = r.height;
    return area;
  });
}
API(void) lcv_findContours(Mat *image, Mat *points, Mat *lengths, Mat *hierarchy, int mode, int method) {
  guard([&] {
    std::vector<std::vector<Point>> contours;
    findContours(*image, contours, *hierarchy, mode, method);
    flatten(contours, *points, *lengths);
  });
}
API(void) lcv_fillPoly(Mat *img, Mat *points, Mat *lengths, COLOR, int shift, int offsetX, int offsetY) {
  guard([&] { fillPoly(*img, unflatten(*points, *lengths), COLOR_VALUE, LINE_8, shift, Point(offsetX, offsetY)); });
}
API(void) lcv_drawContours(Mat *img, Mat *points, Mat *lengths, int index, COLOR, int thickness) {
  guard([&] { drawContours(*img, unflatten(*points, *lengths), index, COLOR_VALUE, thickness); });
}
API(void) lcv_circle(Mat *img, int x, int y, int radius, COLOR, int thickness, int lineType) {
  guard([&] { circle(*img, Point(x, y), radius, COLOR_VALUE, thickness, lineType); });
}
API(void) lcv_line(Mat *img, int x1, int y1, int x2, int y2, COLOR, int thickness, int lineType) {
  guard([&] { line(*img, Point(x1, y1), Point(x2, y2), COLOR_VALUE, thickness, lineType); });
}
API(void) lcv_rectangle(Mat *img, int x1, int y1, int x2, int y2, COLOR, int thickness, int lineType) {
  guard([&] { rectangle(*img, Point(x1, y1), Point(x2, y2), COLOR_VALUE, thickness, lineType); });
}
API(void) lcv_drawMarker(Mat *img, int x, int y, COLOR, int markerType, int markerSize, int thickness, int lineType) {
  guard([&] { drawMarker(*img, Point(x, y), COLOR_VALUE, markerType, markerSize, thickness, lineType); });
}
API(void) lcv_putText(Mat *img, const char *text, int x, int y, int fontFace, double fontScale, COLOR, int thickness, int lineType) {
  guard([&] { putText(*img, text, Point(x, y), fontFace, fontScale, COLOR_VALUE, thickness, lineType); });
}
API(void) lcv_warpPerspective(Mat *src, Mat *dst, Mat *m, int width, int height, int flags, int borderMode, COLOR) {
  guard([&] { warpPerspective(*src, *dst, *m, Size(width, height), flags, borderMode, COLOR_VALUE); });
}

// ---- geometry ----

API(void) lcv_getPerspectiveTransform(Mat *src, Mat *dst, Mat *m) {
  guard([&] { *m = getPerspectiveTransform(*src, *dst); });
}
API(double) lcv_contourArea(Mat *contour) {
  return guard([&] { return contourArea(*contour); });
}
API(double) lcv_arcLength(Mat *curve, int closed) {
  return guard([&] { return arcLength(*curve, closed != 0); });
}
API(void) lcv_approxPolyDP(Mat *curve, Mat *dst, double epsilon, int closed) {
  guard([&] { approxPolyDP(*curve, *dst, epsilon, closed != 0); });
}
// rect = [cx, cy, width, height, angle]
API(void) lcv_minAreaRect(Mat *points, float *rect) {
  guard([&] {
    const RotatedRect r = minAreaRect(*points);
    rect[0] = r.center.x;
    rect[1] = r.center.y;
    rect[2] = r.size.width;
    rect[3] = r.size.height;
    rect[4] = r.angle;
  });
}
API(void) lcv_boxPoints(const float *rect, Mat *dst) {
  guard([&] { boxPoints(RotatedRect(Point2f(rect[0], rect[1]), Size2f(rect[2], rect[3]), rect[4]), *dst); });
}

// ---- imgcodecs ----

API(void) lcv_imdecode(Mat *buf, Mat *dst, int flags) {
  guard([&] { *dst = imdecode(*buf, flags); });
}
API(int) lcv_imencode(const char *ext, Mat *img, Mat *dst, const int *params, int count) {
  return guard([&] {
    std::vector<uchar> buf;
    const bool ok = imencode(ext, *img, buf, std::vector<int>(params, params + count));
    Mat(buf, true).copyTo(*dst);
    return (int)ok;
  });
}

int main() {
  utils::logging::setLogLevel(utils::logging::LOG_LEVEL_SILENT);
  return 0;
}
