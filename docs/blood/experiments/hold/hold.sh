#!/bin/bash
# Every way a `do` can be cut off, with real processes, side by side. Linux and macOS.
H=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); T=$(cd "$(mktemp -d)" && pwd -P); PY=$(command -v python3)
new() { J=$T/$1; mkdir -p "$J"; }
step() { printf '#!%s\n%s\n' "$PY" "import os,subprocess,sys,time
J='$J'
def write(): open(J+'/writes','a').write('w')
def later(s, **k): subprocess.Popen([sys.executable,'-c','import time;time.sleep(%s);open(\"%s/writes\",\"a\").write(\"w\")'%(s,J)], **k)
def done(): print('{\"done\":true}',flush=True)
$1" > "$J/step"; chmod +x "$J/step"; }
begin() { "$H" "do" "$J" "$J/step" "$1" 2> "$J/log" & P=$!; for _ in $(seq 100); do [ -s "$J/.$(basename "$J").reply" ] && break; sleep .05; done; sleep .5; K=$(sed -n 's/^keeper //p' "$J/log"); }
look() { "$H" look "$J"; }
want() { got=$(eval "$2"); case "$got" in $3) echo "ok    $1: $got";; *) echo "WRONG $1: $got (wanted $3)";; esac; }
stop() { kill -9 "$@" 2>/dev/null; wait "$P" 2>/dev/null; }
wrote() { cat "$J/writes" 2>/dev/null | wc -c | tr -d ' '; }

release() { step "time.sleep(1.5); write(); done()"; begin 9000; stop $P
  want "release killed, do alive" look '*Running*'; sleep 2; want "  its reply was not lost" look '*Said*done*'; }
killed() { step "later(1.5, start_new_session=True); time.sleep(.3); os.kill(os.getpid(),9)"; begin 9000; wait $P
  want "do killed, its worker had closed the lock" look '*Broke*killed*'; sleep 1.5; want "  that worker never wrote" wrote 0; }
helper() { step "later(4, close_fds=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); done()"; begin 9000
  want "do done, its helper keeps the lock open" look '*Said*done*'; }
keeper() { step "time.sleep(2); done()"; begin 9000; stop $P $K
  want "release and keeper killed, do alive" look '*Running*'; sleep 2.2; want "  and once that do has ended" look '*Ended*Closed*'; }
all() { step "later(3, start_new_session=True); open(J+'/pid','w').write(str(os.getpid())); time.sleep(9)"; begin 9000; stop $P $K $(cat "$J/pid")
  want "all three killed, a worker had closed the lock" look '*Running*'; want "  the way out past the limit" '"$H" end "$J"' 'ended true'
  want "  and then" look '*Ended*Closed*'; sleep 3; want "  that worker never wrote" wrote 0; }
hung() { step "time.sleep(30)"; begin 1500; stop $P; sleep 2; want "release killed, do hung: the keeper kept the limit" look '*Broke*out-of-time*'; }
late() { step "write()"; touch "$J/.$(basename "$J").lock"; printf %s "$("$H" here):$J" > "$J/place"; want "keeper never started" look '*Closed*'
  echo "{\"journal\":\"$J\",\"name\":\"late\",\"step\":\"$J/step\",\"input\":\"\",\"limit_ms\":900}" | "$H" keep; want "  a keeper that comes late runs nothing" wrote 0; }
copied() { step "done()"; begin 9000; wait $P; mkdir "$T/elsewhere"; J=$T/elsewhere/copied; mkdir "$J"; cp "$T"/copied/.copied.* "$T/copied/place" "$J"; want "a copied journal" look '*Unknown*else*'; }
missing() { printf %s "$("$H" here):$J" > "$J/place"; want "a missing lock file" look '*Unknown*missing*'; }

for c in release killed helper keeper all hung late copied missing; do ( new $c; $c > "$T/$c.out" 2>&1 ) & done; wait
for c in release killed helper keeper all hung late copied missing; do cat "$T/$c.out"; done
! grep -q WRONG "$T"/*.out
