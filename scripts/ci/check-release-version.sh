#!/usr/bin/env bash
# Make the release version and CI build number: MAJOR.YYMMDD.BUILD, for example
# 1.261218.138 (major 1, 2026-12-18 in UTC, build 138). Date and build number
# only go up, so a build is never below one already on TestFlight. No one types
# a version, and tag names don't matter.
#
# MAJOR is marketing_version in scripts/generate_project.rb; the committed
# WukongMind.xcodeproj must agree with it.
#
# Env:
#   BUILD_BASE         Base offset added to GITHUB_RUN_NUMBER (default: 100).
#   GITHUB_RUN_NUMBER  Monotonic workflow run number (required in GitHub Actions).
#   MIN_BUILD          Minimum build number that computed build must strictly exceed
#                      (defaults to 105 on kccarlos/WuKongMind, where M1 shipped 104
#                      and 105; 0 elsewhere).
#   PROJECT_ROOT       Optional repository root override (defaults to this repo).
set -euo pipefail

repo_root="${PROJECT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
generator="$repo_root/scripts/generate_project.rb"
pbxproj="$repo_root/WukongMind.xcodeproj/project.pbxproj"

if [[ ! -f "$generator" ]]; then
  echo "::error::Generator script not found at $generator" >&2
  exit 1
fi
if [[ ! -f "$pbxproj" ]]; then
  echo "::error::Xcode project not found at $pbxproj" >&2
  exit 1
fi

gen_versions=()
while IFS= read -r line; do
  [[ -n "$line" ]] && gen_versions+=("$line")
done < <(sed -nE 's/^[[:space:]]*marketing_version[[:space:]]*=[[:space:]]*"([^"]+)".*$/\1/p' "$generator")

if [[ ${#gen_versions[@]} -ne 1 ]]; then
  echo "::error file=scripts/generate_project.rb::Expected exactly one marketing_version in scripts/generate_project.rb (found ${#gen_versions[@]})." >&2
  exit 1
fi
generator_version="${gen_versions[0]}"

if [[ ! "$generator_version" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error file=scripts/generate_project.rb::marketing_version must be the major version only, e.g. 1 (got '$generator_version'); CI adds the date and build number." >&2
  exit 1
fi

pbx_versions=()
while IFS= read -r line; do
  [[ -n "$line" ]] && pbx_versions+=("$line")
done < <(sed -nE 's/^[[:space:]]*MARKETING_VERSION = "?([^";]+)"?;$/\1/p' "$pbxproj" | LC_ALL=C sort -u)

if [[ ${#pbx_versions[@]} -eq 0 ]]; then
  echo "::error file=WukongMind.xcodeproj/project.pbxproj::No MARKETING_VERSION found in WukongMind.xcodeproj/project.pbxproj." >&2
  exit 1
fi
if [[ ${#pbx_versions[@]} -gt 1 ]]; then
  echo "::error file=WukongMind.xcodeproj/project.pbxproj::Inconsistent MARKETING_VERSION values in WukongMind.xcodeproj/project.pbxproj: ${pbx_versions[*]}" >&2
  exit 1
fi
pbx_version="${pbx_versions[0]}"

if [[ "$pbx_version" != "$generator_version" ]]; then
  echo "::error::WukongMind.xcodeproj MARKETING_VERSION ($pbx_version) does not match scripts/generate_project.rb ($generator_version). Run 'ruby scripts/generate_project.rb' and commit the result." >&2
  exit 1
fi

major="$generator_version"

build_base="${BUILD_BASE:-100}"
if [[ ! "$build_base" =~ ^[0-9]+$ ]]; then
  echo "::error::BUILD_BASE must be a non-negative integer (got '$build_base')." >&2
  exit 1
fi

run_number="${GITHUB_RUN_NUMBER:-}"
if [[ -z "$run_number" ]]; then
  if [[ "${GITHUB_ACTIONS:-false}" == "true" || -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "::error::GITHUB_RUN_NUMBER is not set." >&2
    exit 1
  fi
  echo "Major version: $major (no GITHUB_RUN_NUMBER, so no release version)"
  exit 0
fi

if [[ ! "$run_number" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::GITHUB_RUN_NUMBER must be a positive integer (got '$run_number')." >&2
  exit 1
fi

if [[ -n "${MIN_BUILD:-}" ]]; then
  min_build="$MIN_BUILD"
elif [[ "${GITHUB_REPOSITORY:-kccarlos/WuKongMind}" =~ ^[Kk]ccarlos/[Ww]u[Kk]ong[Mm]ind$ ]]; then
  min_build=105
else
  min_build=0
fi

if [[ ! "$min_build" =~ ^[0-9]+$ ]]; then
  echo "::error::MIN_BUILD must be a non-negative integer (got '$min_build')." >&2
  exit 1
fi

build=$((10#$build_base + 10#$run_number))
if (( build <= 10#$min_build )); then
  echo "::error::Computed build number $build (BUILD_BASE=$build_base + GITHUB_RUN_NUMBER=$run_number) must be greater than $min_build." >&2
  exit 1
fi

version="$major.$(date -u +%y%m%d).$build"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "version=$version"
    echo "build=$build"
  } >>"$GITHUB_OUTPUT"
fi
echo "Marketing version: $version, build number: $build"
