#!/bin/zsh
# Compatibility entrypoint; the fail-closed implementation requires Node 24.
exec node "${0:A:h}/ipad-tower-save.mjs" "$@"
