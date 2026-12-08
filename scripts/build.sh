#!/usr/bin/env bash
set -euo pipefail

# Check out every submodule at the commit recorded by the parent repository.
git submodule update --init --recursive

# Submodules that declare `branch` in .gitmodules publish the latest tip of that
# branch. Submodules without `branch`, such as the frozen content/wg/pkimm/1.0.0
# snapshot, stay at the recorded commit.
while IFS= read -r key; do
  name="${key#submodule.}"
  name="${name%.branch}"
  path="$(git config -f .gitmodules --get "submodule.${name}.path")"
  git submodule update --remote -- "$path"
  echo "Submodule ${path} at $(git -C "$path" rev-parse --short HEAD)"
done < <(git config -f .gitmodules --name-only --get-regexp '^submodule\..*\.branch$')

node --experimental-strip-types scripts/build-site.mjs
