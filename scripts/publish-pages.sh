#!/usr/bin/env bash
# Publishes a folder to the gh-pages branch: the site itself (target "."), or a pull request's preview under pr-preview/.
# An empty folder argument removes the target. Every run also removes previews whose pull request has closed, since a
# closing run can be skipped or fail. Another publish landing first is retried on top of it.
# Usage: scripts/publish-pages.sh <folder or ""> <"." or pr-preview/pr-N>    Needs GH_TOKEN and GITHUB_REPOSITORY.
set -euo pipefail
from="$1"; to="$2"
[[ "$to" == . || "$to" =~ ^pr-preview/pr-[0-9]+$ ]] || { echo "Not a place to publish: $to" >&2; exit 1; }
[[ "$to" != . || -f "$from/index.html" ]] || { echo "No site in '$from'." >&2; exit 1; }
open="$(gh api "repos/$GITHUB_REPOSITORY/pulls?state=open&per_page=100" --jq '.[].number')"
remote="${PAGES_REMOTE:-https://x-access-token:$GH_TOKEN@github.com/$GITHUB_REPOSITORY.git}"
work="$(mktemp -d)"
for try in 1 2 3 4 5; do
  pages="$work/$try"
  git clone -q --depth 1 --branch gh-pages "$remote" "$pages"
  if [ "$to" = . ]; then
    find "$pages" -mindepth 1 -maxdepth 1 ! -name .git ! -name .nojekyll ! -name CNAME ! -name pr-preview -exec rm -rf {} +
  else
    rm -rf "${pages:?}/$to"
  fi
  if [ -n "$from" ]; then mkdir -p "$pages/$to"; cp -R "$from/." "$pages/$to/"; fi
  for old in "$pages"/pr-preview/pr-*/; do
    n="$(basename "$old")"; n="${n#pr-}"
    # 100 open pull requests is a full page: some could be missing from it, so nothing is removed.
    if [ -d "$old" ] && [ "$(wc -l <<<"$open")" -lt 100 ] && [ "pr-preview/pr-$n" != "$to" ] && ! grep -qx "$n" <<<"$open"; then rm -rf "$old"; fi
  done
  git -C "$pages" add -A
  if git -C "$pages" diff --cached --quiet; then echo "Nothing changed."; exit 0; fi
  git -C "$pages" -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" commit -qm "Publish $to from ${GITHUB_SHA:-a local build}"
  if git -C "$pages" push -q origin gh-pages; then exit 0; fi
  sleep $((RANDOM % 5 + try * 2))
done
echo "Couldn't publish after 5 tries." >&2
exit 1
