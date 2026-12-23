#!/bin/bash
# Kill the machine mid-`do`; a second machine must refuse until the first `do` has ended.
H=$1; J=$(mktemp -d); S=$J/step
printf '#!/bin/sh\nread x\nsleep 2\ndate +%%s.%%N >> %s/writes\necho "{\\"done\\":true}"\n' $J > $S; chmod +x $S
$H $J/j acme/web $S > $J/out 2>&1 & P=$!
sleep .4; echo -n "while the first runs:    "; $H $J/j acme/web $S; echo "  exit $?"
kill -9 $P; wait $P 2>/dev/null
echo -n "first killed, do alive:  "; $H $J/j acme/web $S; echo "  exit $?"
sleep 2; echo "writes so far: $(wc -l < $J/writes)"
echo -n "after the do has ended:  "; $H $J/j acme/web $S; echo "  exit $?"
if command -v node >/dev/null && [ "$(uname)" = Linux ]; then
node -e 'const c=require("crypto"),n=require("net");const a="\0estate-release-"+c.createHash("sha256").update(process.argv[1]).digest("hex");n.createServer().listen(a,()=>setTimeout(()=>process.exit(),1500))' $J/j/route/acme/web & sleep .4
echo -n "Node release holds route:"; $H $J/j acme/web $S; echo "  exit $?"; wait; fi
rm -r $J
