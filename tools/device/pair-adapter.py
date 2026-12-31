"""Pair one Android phone with this host's adb over Wireless debugging (MOBI-82).

The adapter of Bloodbank's ephemeral secret ingress for bloodbank.project.device.pair. Bloodbank's
services/ephemeral-ingress/service.py loads it, takes the six-digit code from the caller over core NATS, and calls
perform() once with it. Broker, handle, journal and reply are all on that side; see docs/mobi8-device-enrollment.md.

It asks the adb server over its socket, as adb-wire.mjs does, and never runs the adb client: no child process gets to
hold the code, and a socket cannot start an adb server inside the ingress service, which would end with it.
"""
import contextlib
import re
import socket
import time

COMMAND = "https://33god.dev/schemas/bloodbank/project/device.pair.json"
PAIRING = re.compile(r"_adb-tls-pairing\._tcp\.?\Z")
ANSWER_SECONDS = 30  # the phone and the server run a key exchange before adb answers
CONNECT_SECONDS = 10  # adb connects to a phone it has just paired by itself


class PairingError(Exception):
    """The text is fixed: never the code, never what adb said."""


class Phone:
    """What this host's adb server says, by the name a phone advertises: adb-<serial>-<suffix>."""

    def __init__(self, port):
        self.port = port

    def ask(self, *parts, seconds=5):
        frame = bytearray().join((b"%04x" % sum(map(len, parts)), *parts))
        try:
            with socket.create_connection(("127.0.0.1", self.port), timeout=5) as link, link.makefile("rb") as answer:
                link.settimeout(seconds)
                link.sendall(frame)
                if answer.read(4) != b"OKAY":
                    raise PairingError("adb refused the request")
                size = int(answer.read(4), 16)
                text = answer.read(size)
                if len(text) != size:
                    raise PairingError("adb did not finish its answer")
                return text.decode()
        except (OSError, ValueError):
            raise PairingError("adb did not answer") from None
        finally:
            frame[:] = bytes(len(frame))

    def rows(self, request):
        return [line.split("\t") for line in self.ask(request).splitlines()]

    def authorize(self, _caller, scope):
        """The pairing dialog is open on that phone, at that endpoint, as adb itself lists it. Two listings are neither."""
        name, at = scope["resource"]["id"], scope["parameters"]
        listed = [row[2] for row in self.rows(b"host:mdns:services") if len(row) == 3 and row[0] == name and PAIRING.match(row[1])]
        return listed == [f"{at['address']}:{at['port']}"]

    def connected(self, name):
        return [f"{name}._adb-tls-connect._tcp", "device"] in self.rows(b"host:devices")

    def appears(self, name):
        deadline = time.monotonic() + CONNECT_SECONDS
        while True:
            with contextlib.suppress(PairingError):
                if self.connected(name):
                    return True
            if time.monotonic() > deadline:
                return False
            time.sleep(0.25)

    def perform(self, scope, code):
        """Return once that phone is paired. Anything else raises, and the caller hears that the outcome is uncertain."""
        if len(code) != 6 or not code.isdigit():
            raise PairingError("a pairing code is six digits")
        name, at = scope["resource"]["id"], scope["parameters"]
        before = self.connected(name)
        try:
            answer = self.ask(b"host:pair:", code, f":{at['address']}:{at['port']}".encode(), seconds=ANSWER_SECONDS)
        except PairingError:
            answer = None  # the pairing may have gone on without us
        if answer is not None and not (answer.startswith("Successfully paired to ") and answer.endswith(f" [guid={name}]")):
            raise PairingError("adb did not pair that phone")
        # After a success this only spares the enrollment that follows a phone that is still connecting.
        arrived = self.appears(name)
        if answer is None and (before or not arrived):
            raise PairingError("adb never said whether it paired")


def operations(_spawn, settings):
    phone = Phone(settings["adb_port"])
    return [("wireless_pair", COMMAND, phone.authorize, phone.perform)]
