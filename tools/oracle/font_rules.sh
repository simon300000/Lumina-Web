# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by run.sh and test_font_rules.sh.
#
# font_rules DIRECTORY...  prints sandbox rules that block reading, listing and metadata of each
# directory. Links are checked by their real target. macOS also shows /Library and parts of
# /System below /System/Volumes/Data, so each directory is blocked under that name too.
#
# The rules name file-read-data and file-read-metadata: an earlier allow rule for one of them
# stays in force after a "file-read*" rule, so "file-read*" alone would not block everything.
font_rules() {
  local path
  for path in "$@"; do
    printf '(deny file-read* file-read-data file-read-metadata (subpath "%s") (subpath "/System/Volumes/Data%s"))' \
      "$path" "$path"
  done
}
