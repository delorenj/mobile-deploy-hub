#!/bin/zsh
# Drive Tower on the shared QA iPad through a running WebDriverAgent. Runs ON THE MAC (hub-mac)
# under the hub's iPad lease; see docs/ipad-touch-wda.md for starting the runner.
#   ipad-wda.zsh launch SHOT.png         fresh-launch io.lasertoast.tolt, print session id + app state (4 = foreground), save a screenshot
#   ipad-wda.zsh shot   SHOT.png         screenshot of the current screen
#   ipad-wda.zsh tap    X Y SHOT.png     one touch tap at (X,Y) in window points, then a screenshot
#   ipad-wda.zsh drag   X1 Y1 X2 Y2 SHOT.png   touch drag, then a screenshot
# WDA_URL defaults to the iPad's LAN address from the runner's ServerURLHere line (/tmp/wda-run.log).
# Coordinates are window points (1024x768 when the iPad is landscape, 768x1024 portrait), and the
# screenshot is raw device orientation: Tower is portrait-only, so on a landscape iPad it comes out
# rotated 90 degrees (rotate it 90 degrees clockwise to read it). Work out a tap point from the
# screenshot: point = pixel / 2, mapped through the rotation.
W=${WDA_URL:-$(sed -n 's/.*ServerURLHere->\(.*\)<-ServerURLHere.*/\1/p' /tmp/wda-run.log | tail -1)}
SIDF=/tmp/ipad-wda.sid
J='Content-Type: application/json'
shot() { curl -s -m 30 $W/screenshot | python3 -c "import sys,json,base64;open(sys.argv[1],'wb').write(base64.b64decode(json.load(sys.stdin)['value']))" "$1"; }
act() { curl -s -m 30 -X POST $W/session/$(cat $SIDF)/actions -H "$J" -d "$1" >/dev/null; }
case $1 in
  launch)
    curl -s -m 60 -X POST $W/session -H "$J" -d '{"capabilities":{"alwaysMatch":{"bundleId":"io.lasertoast.tolt","shouldWaitForQuiescence":false}}}' \
      | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('sessionId') or d['value']['sessionId'])" > $SIDF
    echo "session $(cat $SIDF)"; sleep 6
    curl -s -m 30 -X POST $W/session/$(cat $SIDF)/wda/apps/state -H "$J" -d '{"bundleId":"io.lasertoast.tolt"}'
    shot "$2" ;;
  shot) shot "$2" ;;
  tap)
    act "{\"actions\":[{\"type\":\"pointer\",\"id\":\"f1\",\"parameters\":{\"pointerType\":\"touch\"},\"actions\":[{\"type\":\"pointerMove\",\"duration\":0,\"x\":$2,\"y\":$3},{\"type\":\"pointerDown\",\"button\":0},{\"type\":\"pause\",\"duration\":80},{\"type\":\"pointerUp\",\"button\":0}]}]}"
    sleep 4; shot "$4" ;;
  drag)
    act "{\"actions\":[{\"type\":\"pointer\",\"id\":\"f1\",\"parameters\":{\"pointerType\":\"touch\"},\"actions\":[{\"type\":\"pointerMove\",\"duration\":0,\"x\":$2,\"y\":$3},{\"type\":\"pointerDown\",\"button\":0},{\"type\":\"pointerMove\",\"duration\":200,\"x\":$(( ($2+$4)/2 )),\"y\":$(( ($3+$5)/2 ))},{\"type\":\"pointerMove\",\"duration\":600,\"x\":$4,\"y\":$5},{\"type\":\"pause\",\"duration\":150},{\"type\":\"pointerUp\",\"button\":0}]}]}"
    sleep 3; shot "$6" ;;
  *) sed -n '2,12p' $0; exit 2 ;;
esac
