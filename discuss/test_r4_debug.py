"""补充回归：强席阻塞项与投入私有目录/文件权限必须收紧。"""
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
os.environ.setdefault("WORKER_STATE_DIR", tempfile.mkdtemp(prefix="worker-state-r4-perm-"))
import worker  # noqa: E402


class PrivateStoragePermissionsTests(unittest.TestCase):
    def test_private_state_directories_and_files_are_owner_only(self):
        with tempfile.TemporaryDirectory(prefix="r4-perm-") as tmp:
            root = Path(tmp)
            state = root / "state"
            with patch.object(worker, "STATE_DIR", state), patch.object(worker, "HOME", root):
                topic = {"id": 1, "publicId": "perm", "title": "t", "body": "b"}
                path = worker.strong_blocker_ledger_path(topic)
                worker.save_strong_blocker_ledger(topic, worker._new_strong_blocker_ledger(topic))
                d = path.parent
                self.assertEqual(stat.S_IMODE(os.lstat(d).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.lstat(path).st_mode), 0o600)
                telemetry = worker.r4_telemetry_path(topic)
                self.assertEqual(stat.S_IMODE(os.lstat(telemetry.parent).st_mode), 0o700)
                worker.save_r4_telemetry(topic, worker._new_r4_telemetry(topic))
                self.assertEqual(stat.S_IMODE(os.lstat(telemetry).st_mode), 0o600)


if __name__ == "__main__":
    unittest.main()
