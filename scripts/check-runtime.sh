#!/usr/bin/env bash
set -euo pipefail

image=${1:?Expected a built runtime image}
docker run --rm "$image" nginx -t
container=$(docker run -d -p 127.0.0.1::80 "$image")
trap 'docker rm -f "$container" >/dev/null' EXIT
origin="http://$(docker port "$container" 80/tcp)"
html=$(curl -fsS --retry 5 --retry-connrefused "$origin/")
grep -Fq '<div id="root">' <<< "$html"
asset=$(grep -oE 'src="\.?/assets/[^"]+\.js"' <<< "$html" | cut -d'"' -f2 | head -1)
curl -fsS -o /dev/null -w '%{content_type}' "$origin${asset#.}" | grep -q javascript
