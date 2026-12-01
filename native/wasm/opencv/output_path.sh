# SPDX-License-Identifier: AGPL-3.0-only
# The path checks of build.sh, which deletes and writes files in its output directory. build.sh calls them
# before anything else. Hard links and changes by other programs during the build are not checked.

# check_output_path ROOT OUT: accept OUT only if it is below ROOT/build. ROOT and OUT must be absolute paths
# without empty parts, "." or "..". This only compares text and does not use any files.
check_output_path() {
  case "$1/" in
    /?*) ;;
    *) echo "LUMINA_OPENCV_OUT: the checkout is not an absolute path: $1" >&2; return 1 ;;
  esac
  case "$1/|$2/" in
    *//* | */./* | */../*) ;;
    *) case "$2" in "$1/build/"?*) return 0 ;; esac ;;
  esac
  echo "LUMINA_OPENCV_OUT must be an absolute path below $1/build, without \".\", \"..\" or empty parts: $2" >&2
  return 1
}

# check_no_links ROOT OUT: refuse symbolic links from ROOT/build to OUT, and in place of everything that
# build.sh deletes or writes in OUT. Only call this after check_output_path accepted the same paths.
check_no_links() {
  local part="$1" rest="${2#"$1"/}" name
  while [ -n "$rest" ]; do
    part="$part/${rest%%/*}"
    if [ -L "$part" ]; then echo "refusing to use a symbolic link: $part" >&2; return 1; fi
    case "$rest" in */*) rest="${rest#*/}" ;; *) rest= ;; esac
  done
  for name in source cv install downloads binding opencv.stamp opencv.mjs opencv.wasm \
    configure.log build.log install.log binding-configure.log; do
    if [ -L "$2/$name" ]; then echo "refusing to use a symbolic link: $2/$name" >&2; return 1; fi
  done
}
