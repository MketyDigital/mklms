import datetime as dt
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("shadow", Path(__file__).resolve().parents[1] / "scripts" / "audit-shadow-window.py")
shadow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shadow)


class ShadowAuditTests(unittest.TestCase):
    def test_complete_window_and_private_aggregate(self):
        dates = shadow.days_between(shadow.FROM, shadow.UNTIL)
        self.assertEqual(len(dates), 7)
        self.assertEqual(dates[-1], "2026-12-24")
        t = ["private-a", "private-b"]
        s = {(t[0], dates[0]): (10000, 20, 1)}
        a = {(t[0], dates[0]): (10001, 22, 3), (t[1], dates[1]): (1, 7, 1)}
        d = {(t[0], dates[0]): (9999, 19)}
        report = shadow.compare(t, dates, s, a, d)
        self.assertEqual(report[0]["capped_tenant_days"], 1)
        self.assertEqual(report[0]["unknown_lengths"], 1)
        self.assertEqual(report[0]["mismatched_request_days"], 1)
        self.assertEqual(report[1]["missing_shadow"], 1)
        self.assertEqual(report[1]["missing_daily"], 1)
        self.assertEqual(report[2]["no_observation_both"], 2)
        self.assertNotIn("private-", str(report))

    def test_early_execution_never_contacts_production(self):
        with patch.object(shadow.urllib.request, "urlopen") as net:
            shadow.main(dt.datetime(2026, 12, 25, 23, 59, tzinfo=shadow.UTC))
            net.assert_not_called()

    def test_measurement_integrity(self):
        self.assertEqual(shadow.keyed([{"t":"a","d":"x","n":"12.0"}], "t", "d", ("n",)), {("a","x"):(12,)})
        for bad in ("1.5", "-1", "NaN", "Infinity"):
            with self.assertRaises(ValueError):
                shadow.keyed([{"t":"a","d":"x","n":bad}], "t", "d", ("n",))
        with self.assertRaises(ValueError):
            shadow.keyed([{"t":"a","d":"x","n":1}]*2, "t", "d", ("n",))


if __name__ == "__main__":
    unittest.main()
