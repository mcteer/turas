"""Synthetic isolation checks: no real file opens, connections or global hooks."""
import os
import unittest
from unittest.mock import call, patch

import worker


class WorkerIsolation(unittest.TestCase):
    def test_audit_denies_process_network_and_native_calls(self):
        for event in ('os.posix_spawn', 'os.posix_spawnp', 'os.kill', 'os.forkpty',
                      'ctypes.dlopen', 'ctypes.dlsym', 'ctypes.call_function',
                      'socket.connect', 'subprocess.Popen', 'os.fork', 'os.exec'):
            with self.subTest(event=event), self.assertRaises(PermissionError):
                worker.audit(event, ())
        worker.audit('import', ())

    def setUp(self):
        def mock(target):
            p = patch(target)
            self.addCleanup(p.stop)
            return p.start()

        self.socket = mock('socket.socket')
        self.sock = self.socket.return_value.__enter__.return_value
        self.sock.connect.side_effect = PermissionError
        self.open = mock('os.open')
        self.open.side_effect = PermissionError
        self.close = mock('os.close')

    def test_requires_explicit_denial_of_every_capability(self):
        worker.check_isolation()
        self.sock.connect.assert_called_once_with(('127.0.0.1', 1))
        self.assertEqual(self.open.call_args_list, [
            call('/dev/null', os.O_WRONLY),
            call('..', os.O_RDONLY | os.O_DIRECTORY),
            call('/Users', os.O_RDONLY | os.O_DIRECTORY),
        ])
        self.close.assert_not_called()

    def test_network_success_or_unrelated_failure_is_not_denial(self):
        for effect, error in ((None, PermissionError), (ConnectionRefusedError, ConnectionRefusedError),
                              (TimeoutError, TimeoutError)):
            self.sock.connect.side_effect = effect
            with self.subTest(effect=effect), self.assertRaises(error):
                worker.check_isolation()

    def test_allowed_descriptor_is_closed_and_rejected(self):
        for index in range(3):
            self.open.side_effect = [PermissionError] * index + [42]
            self.close.reset_mock()
            with self.subTest(index=index), self.assertRaises(PermissionError):
                worker.check_isolation()
            self.close.assert_called_once_with(42)

    def test_failed_probe_precedes_hook_and_job(self):
        self.sock.connect.side_effect = None
        with patch.object(worker, 'sys') as runtime, patch.object(os, 'environ', {}), \
                patch.object(worker, 'read') as read:
            runtime.version_info = (3, 12, 14)
            runtime.flags.isolated = runtime.flags.no_site = runtime.flags.dont_write_bytecode = 1
            with self.assertRaises(PermissionError):
                worker.main()
            self.sock.connect.assert_called_once()
            runtime.addaudithook.assert_not_called()
            read.assert_not_called()

    def test_missing_path_is_not_denial(self):
        self.open.side_effect = FileNotFoundError
        with self.assertRaises(FileNotFoundError):
            worker.check_isolation()
