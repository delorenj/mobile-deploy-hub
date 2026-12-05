#!/bin/zsh
# Compatibility entrypoint; see docs/ipad-touch-wda.md for the fenced runner route.
exec node "${0:A:h}/ipad-wda.mjs" "$@"
