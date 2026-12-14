#!/bin/sh
# Compare committed history only. Never switch branches, update the index or run upstream code.
set -eu

case "${1-}" in
  --fetch) git fetch --no-tags --no-recurse-submodules upstream refs/heads/main:refs/remotes/upstream/main ;;
  '') printf '%s\n' 'Using local refs. Pass --fetch to refresh upstream/main.' ;;
  *) echo 'Usage: sh scripts/fork-status.sh [--fetch]' >&2; exit 2 ;;
esac

base=$(git rev-parse --verify refs/heads/main)
ours=$(git rev-parse --verify refs/heads/custom)
theirs=$(git rev-parse --verify refs/remotes/upstream/main)
printf 'main          %s\ncustom        %s\nupstream/main %s\n' "$base" "$ours" "$theirs"
if ! git merge-base --is-ancestor "$base" "$theirs"; then
  echo 'STOP: main cannot fast-forward to upstream/main. Check local commits or upstream history.' >&2
  exit 2
fi
pending=$(git rev-list --count "$ours..$theirs")
printf 'Upstream commits pending in main: %s, in custom: %s\n' "$(git rev-list --count "$base..$theirs")" "$pending"
if [ "$pending" -eq 0 ]; then exit 0; fi
git log -15 --format='%h %s' "$ours..$theirs"
git diff --stat --stat-count=25 "$ours...$theirs"
if git merge-tree --write-tree --name-only "$ours" "$theirs"; then
  echo 'No textual conflicts predicted. Review and regression tests still needed.'
else
  result=$?
  if [ "$result" -eq 1 ]; then echo 'Conflicts predicted. Resolve on a sync branch.' >&2; fi
  exit "$result"
fi
