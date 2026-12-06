#!/usr/bin/env bash
# Golden-file / behavioral regression tests for opencode-remote-cli.sh.
#
# These run entirely against a temporary CONFIG_FILE (no OpenCode, no network, no remote host),
# so they are safe to run in CI and on every change. The critical regression they guard is the
# config-truncation bug: `init`/`add` used to pipe the config into `python3 -` while also using a
# heredoc for the script; the heredoc overrode the pipe, the JSON parse raised, and write_config
# overwrote the user's config with an empty file while still printing "Plugin initialized".
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLI="$SCRIPT_DIR/../opencode-remote-cli.sh"

PASS=0
FAIL=0
TMPROOT="$(mktemp -d)"
trap 'rm -rf "$TMPROOT"' EXIT

ok()   { PASS=$((PASS+1)); echo "  ok   - $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL - $1"; }

check() { # check <desc> <condition-already-evaluated 0/1>
  if [ "$2" -eq 0 ]; then ok "$1"; else bad "$1"; fi
}

# fresh_config <name> -> sets CONFIG_FILE to a new temp config seeded with a base object.
fresh_config() {
  local name="$1"
  CONFIG_FILE="$TMPROOT/$name.json"
  export CONFIG_FILE
  cat > "$CONFIG_FILE" <<'JSON'
{
  "theme": "mytheme",
  "model": "some/model",
  "plugin": ["other-plugin"]
}
JSON
}

config_valid_json() { python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$CONFIG_FILE" >/dev/null 2>&1; }
config_has_key()    { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if sys.argv[2] in d else 1)" "$CONFIG_FILE" "$1"; }
plugin_entry()      { python3 -c "
import json,sys
d=json.load(open(sys.argv[1]))
for e in d.get('plugin',[]):
    if isinstance(e,list) and e and e[0]=='opencode-remote-provider':
        print(json.dumps(e[1] if len(e)>1 else {})); break
else:
    print('{}')
" "$CONFIG_FILE"; }
host_names() { python3 -c "
import json,sys
d=json.load(open(sys.argv[1]))
names=[]
for e in d.get('plugin',[]):
    if isinstance(e,list) and e and e[0]=='opencode-remote-provider':
        for prov in (e[1] if len(e)>1 else {}).get('providers',{}).values():
            names += [h.get('name') for h in prov.get('hosts',[])]
print(' '.join(sorted(names)))
" "$CONFIG_FILE"; }

echo "== init preserves existing config and adds the plugin entry =="
fresh_config init
out="$(bash "$CLI" init 2>&1)"; rc=$?
check "init exits 0" "$([ $rc -eq 0 ]; echo $?)"
check "config is still valid JSON after init" "$(config_valid_json; echo $?)"
check "original 'theme' key survived" "$(config_has_key theme; echo $?)"
check "original 'model' key survived" "$(config_has_key model; echo $?)"
check "original 'other-plugin' entry survived" "$(grep -q 'other-plugin' "$CONFIG_FILE"; echo $?)"
check "config is NOT empty" "$([ -s "$CONFIG_FILE" ]; echo $?)"
check "plugin entry was added" "$(plugin_entry | grep -q 'providers'; echo $?)"

echo "== init is idempotent (no duplicate plugin entry) =="
before="$(plugin_entry)"
bash "$CLI" init >/dev/null 2>&1
count="$(python3 -c "
import json,sys
d=json.load(open(sys.argv[1]))
print(sum(1 for e in d.get('plugin',[]) if isinstance(e,list) and e and e[0]=='opencode-remote-provider'))
" "$CONFIG_FILE")"
check "exactly one plugin entry after second init" "$([ "$count" = "1" ]; echo $?)"

echo "== add auto-inits and records the host =="
fresh_config add
bash "$CLI" add default gpu1 ops 22 >/dev/null 2>&1; rc=$?
check "add exits 0" "$([ $rc -eq 0 ]; echo $?)"
check "config valid after add" "$(config_valid_json; echo $?)"
check "host gpu1 present" "$(host_names | grep -qw gpu1; echo $?)"
check "theme survived add" "$(config_has_key theme; echo $?)"

echo "== add second host, list, then remove first =="
bash "$CLI" add default gpu2 ops 2222 >/dev/null 2>&1
listed="$(bash "$CLI" list 2>&1)"
check "list mentions gpu1" "$(echo "$listed" | grep -q gpu1; echo $?)"
check "list mentions gpu2" "$(echo "$listed" | grep -q gpu2; echo $?)"
bash "$CLI" remove default gpu1 >/dev/null 2>&1
check "gpu1 removed" "$(host_names | grep -qvw gpu1; echo $?)"
check "gpu2 still present after remove" "$(host_names | grep -qw gpu2; echo $?)"
check "config valid after remove" "$(config_valid_json; echo $?)"

echo "== re-adding the same host replaces it (no duplicate) =="
fresh_config dup
bash "$CLI" add default gpu1 ops 22 >/dev/null 2>&1
bash "$CLI" add default gpu1 ops 2222 >/dev/null 2>&1
n="$(python3 -c "
import json,sys
d=json.load(open(sys.argv[1]))
for e in d.get('plugin',[]):
    if isinstance(e,list) and e and e[0]=='opencode-remote-provider':
        for prov in (e[1] if len(e)>1 else {}).get('providers',{}).values():
            print(sum(1 for h in prov.get('hosts',[]) if h.get('name')=='gpu1'))
" "$CONFIG_FILE")"
check "gpu1 appears exactly once after re-add" "$([ "$n" = "1" ]; echo $?)"

echo "== write_config refuses to truncate on empty upstream output (regression) =="
# Simulate a transform that yields no stdout: write_config must NOT blank the config. Extract just
# the function (do NOT source the whole CLI — it would run its main body) and feed it empty input.
CONFIG_FILE="$TMPROOT/guard.json"; export CONFIG_FILE
echo '{"keep": true}' > "$CONFIG_FILE"
(
  set +e
  backup_config() { :; }  # no-op backup for the test
  eval "$(sed -n '/^write_config()/,/^}/p' "$CLI")"
  printf '' | write_config
  echo "rc=$?"
) > "$TMPROOT/guard.out" 2>&1
guard_rc="$(grep -o 'rc=[0-9]*' "$TMPROOT/guard.out" | head -1 | cut -d= -f2)"
check "write_config returns non-zero on empty input" "$([ "${guard_rc:-1}" != "0" ]; echo $?)"
check "config unchanged after empty-input write_config" "$(grep -q '"keep": true\|"keep":true' "$TMPROOT/guard.json"; echo $?)"

echo ""
echo "test-cli: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
