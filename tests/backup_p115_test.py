"""backup-p115.py 国内直连/Fail-Closed 逻辑的单元测试。"""
import importlib.util
import io
import json
import os
import socket
import unittest
from unittest import mock

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "scripts", "backup-p115.py")


def load_module(ifindex=6):
    # 只测网络防护逻辑，p115client 用 stub 避免触发 pycryptodome 的原生库加载。
    with mock.patch.dict("sys.modules", {"p115client": mock.MagicMock()}), \
         mock.patch("subprocess.check_output", return_value="interface: en2\n"), \
         mock.patch("socket.if_nametoindex", return_value=ifindex):
        spec = importlib.util.spec_from_file_location("backup_p115_under_test", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    return mod


class FakeIpDetection(unittest.TestCase):
    def setUp(self):
        self.m = load_module()

    def test_fake_and_real_ips(self):
        for ip in ("28.0.0.237", "28.0.1.40", "198.18.0.5", "100.64.0.1", "240.0.0.9"):
            self.assertTrue(self.m._is_fake_ip(ip), ip)
            self.assertFalse(self.m._is_real_public_ipv4(ip), ip)
        for ip in ("47.113.23.100", "112.74.1.54"):
            self.assertFalse(self.m._is_fake_ip(ip), ip)
            self.assertTrue(self.m._is_real_public_ipv4(ip), ip)
        for ip in ("127.0.0.1", "192.168.31.203", "10.0.0.1", "172.19.0.1"):
            self.assertFalse(self.m._is_real_public_ipv4(ip), ip)

    def test_proxy_env_cleared_and_noproxy_star(self):
        self.assertEqual(os.environ.get("NO_PROXY"), "*")
        self.assertIsNone(os.environ.get("HTTP_PROXY"))
        self.assertIsNone(os.environ.get("HTTPS_PROXY"))
        self.assertIsNone(os.environ.get("ALL_PROXY"))


class DohGuard(unittest.TestCase):
    def setUp(self):
        self.m = load_module()

    def test_doh_resolve_caches_real_ip(self):
        payload = json.dumps({"TTL": 60, "Answer": [{"type": 1, "data": "47.113.23.100"}]}).encode()
        resp = mock.MagicMock()
        resp.__enter__.return_value.read.return_value = payload
        with mock.patch.object(self.m._DOH_OPENER, "open", return_value=resp) as opener:
            self.assertEqual(self.m._doh_resolve("webapi.115.com"), ["47.113.23.100"])
            self.assertEqual(self.m._doh_resolve("webapi.115.com"), ["47.113.23.100"])
            self.assertEqual(opener.call_count, 1, "TTL 内应命中缓存")

    def test_doh_failure_is_fail_closed(self):
        with mock.patch.object(self.m._DOH_OPENER, "open", side_effect=OSError("no route")):
            with self.assertRaises(socket.gaierror):
                self.m._doh_resolve("webapi.115.com")

    def test_getaddrinfo_replaces_fake_ip_and_refuses_on_doh_failure(self):
        fake_result = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("28.0.0.237", 443))]
        with mock.patch.object(self.m, "_doh_resolve", return_value=["47.113.23.100"]):
            got = self.m._guarded_getaddrinfo("webapi.115.com", 443)
            self.assertEqual(got[0][4], ("47.113.23.100", 443))
        with mock.patch.object(self.m, "_orig_getaddrinfo", return_value=fake_result), \
             mock.patch.object(self.m, "_doh_resolve", side_effect=socket.gaierror("doh down")):
            with self.assertRaises(socket.gaierror):
                self.m._guarded_getaddrinfo("webapi.115.com", 443)

    def test_real_result_untouched(self):
        real = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("47.113.23.100", 443))]
        with mock.patch.object(self.m, "_orig_getaddrinfo", return_value=real), \
             mock.patch.object(self.m, "_doh_resolve", side_effect=AssertionError("不应调用 DoH")):
            self.assertEqual(self.m._guarded_getaddrinfo("webapi.115.com", 443), real)


class CleanupOrder(unittest.TestCase):
    def test_txt_srt_removed_before_summary_md(self):
        import tempfile
        import time
        m = load_module()
        with tempfile.TemporaryDirectory() as d:
            base = os.path.join(d, "2026-12-08凌晨_主播_03-58-48_主题_纯享版")
            files = [base + ".mp4", base + ".srt", base + ".txt", base + ".摘要.md"]
            old_at = (time.time() - 10 * 86400) * 1000
            state = {}
            for p in files:
                with open(p, "wb") as f:
                    f.write(b"x")
                st = os.stat(p)
                state[p] = {"size": st.st_size, "mtimeMs": int(st.st_mtime * 1000), "at": old_at}
            state_path = os.path.join(d, "upload-state.json")
            removed = []
            orig = os.remove
            def record(p):
                removed.append(os.path.basename(p))
                return orig(p)
            with mock.patch("os.remove", side_effect=record):
                count = m._cleanup(state, state_path, 7)
            self.assertEqual(count, 4)
            md_idx = next(i for i, n in enumerate(removed) if n.endswith(".摘要.md"))
            txt_idx = next(i for i, n in enumerate(removed) if n.endswith(".txt"))
            self.assertLess(txt_idx, md_idx, "必须先删 .txt 再删 .摘要.md，避免摘要服务误重推")
            self.assertEqual([p for p in files if os.path.exists(p)], [])

    def test_summary_md_kept_when_sibling_txt_exists(self):
        import tempfile
        import time
        m = load_module()
        with tempfile.TemporaryDirectory() as d:
            base = os.path.join(d, "2026-12-08凌晨_主播_03-58-48_主题_纯享版")
            txt, md = base + ".txt", base + ".摘要.md"
            for p in (txt, md):
                with open(p, "wb") as f:
                    f.write(b"x")
            old_at = (time.time() - 10 * 86400) * 1000
            state = {md: {"size": 1, "mtimeMs": int(os.stat(md).st_mtime * 1000), "at": old_at}}
            self.assertEqual(m._cleanup(state, os.path.join(d, "s.json"), 7), 0)
            self.assertTrue(os.path.exists(md), ".txt 还在时绝不能删 .摘要.md")


if __name__ == "__main__":
    unittest.main()
