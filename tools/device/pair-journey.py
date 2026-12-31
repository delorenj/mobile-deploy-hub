"""Codes through Bloodbank's real ingress to pair-adapter.py, for pair-adapter.test.mjs.

    pair-journey.py BLOODBANK_INGRESS_DIRECTORY < {"adb_port", "scope", "steps": [code or endpoint port, ...]}

It borrows Bloodbank's own live fixture (a private TLS nats-server with one login per role), sends every code with the
real `bb-emit --secret-stdin`, delivers each stored command a second time, and prints what came back. Exit 77: this
machine cannot run it (no nats-py, nats-server or openssl).
"""
import asyncio
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, sys.argv[1])
try:
    import service
    import test_service
    import wire
except ImportError as error:
    print(f"no {error.name}", file=sys.stderr)
    raise SystemExit(77)

ADAPTER = Path(__file__).with_name("pair-adapter.py")
plan, result = json.load(sys.stdin), {}
test_service.SCOPE = plan["scope"]


class Journey(test_service.Live):
    def operations(self):
        return service.load_adapter(ADAPTER, None, {"adb_port": plan["adb_port"]})

    async def delivered(self, count):
        for _ in range(600):
            info = await self.js.consumer_info(service.STREAM, test_service.CONSUMER)
            if (info.num_pending, info.num_ack_pending) == (0, 0) and info.delivered.consumer_seq >= count:
                return
            await asyncio.sleep(0.05)
        raise AssertionError("commands are still waiting")

    async def runTest(self):
        self.effects = self
        exits, errors, codes = [], [], [step["code"].encode() for step in plan["steps"]]
        async with self.running():
            for step, code in zip(plan["steps"], codes):
                test_service.SCOPE["parameters"]["port"] = step["port"]
                sent = await asyncio.to_thread(self.send, secret=code)
                exits.append(sent.returncode)
                errors.append((sent.stdout + sent.stderr).decode())
                await self.delivered(exits.count(0))
        first = await self.stored()
        async with self.running():  # a new owner, and every command once more
            for subject, command in first:
                if subject == test_service.SUBJECT:
                    await self.js.publish(subject, wire.canonical(command))
            await self.delivered(2 * exits.count(0))
        stored = await self.stored()
        kept = "".join(errors).encode() + b"".join(file.read_bytes() for file in self.dir.rglob("*") if file.is_file())
        result.update(
            exits=exits, commands=[each["data"] for subject, each in first if subject == test_service.SUBJECT],
            answers=[each["data"] for subject, each in stored if subject == test_service.REPLY],
            leaked=[code.decode() for code in codes if code in kept or wire.b64encode(code).encode() in kept])


done = unittest.TextTestRunner(stream=sys.stderr).run(unittest.TestSuite([Journey()]))
if done.skipped:
    raise SystemExit(77)
print(json.dumps(result))
raise SystemExit(0 if done.wasSuccessful() else 1)
