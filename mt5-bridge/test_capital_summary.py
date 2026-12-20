import unittest
from types import SimpleNamespace as Row
from unittest.mock import Mock
from datetime import datetime, timezone

from capital_summary import capital_snapshot, summarize

NOW = int(datetime(2026, 12, 21, 1, tzinfo=timezone.utc).timestamp())  # Monday


def deal(ticket, age, net, entry=1, position=1, volume=1, kind=0, commission=0):
    return Row(ticket=ticket, time=NOW+7200-age, type=kind, entry=entry, position_id=position,
               volume=volume, profit=net, commission=commission, swap=0, fee=0)


class CapitalTests(unittest.TestCase):
    def test_utc_boundary_deposit_fees_and_partial_close(self):
        rows = [deal(1, 4000, 0, 0, commission=-1), deal(2, 3600, -9, volume=.5, commission=-1),
                deal(3, 10, -20, volume=.5), deal(4, 5, 500, kind=2)]
        summary = summarize(rows, 1470, NOW, 7200)
        self.assertEqual(summary, dict(dayPct=-3, weekPct=-3, losses=1, lastLossMs=(NOW-10)*1000))
        self.assertEqual(summarize(rows[:2], 990, NOW, 7200)['losses'], 0)

    def test_streak_counts_complete_positions_not_deals(self):
        rows = [deal(1, 90, 0, 0), deal(2, 80, 5), deal(3, 70, 0, 0, 2, commission=-2),
                deal(4, 60, 1, position=2), deal(5, 50, 0, 0, 3), deal(6, 40, -1, position=3)]
        self.assertEqual(summarize(reversed(rows), 1003, NOW, 7200)['losses'], 2)
        self.assertIsNone(summarize(rows[-1:], 999, NOW, 7200)['losses'])
        self.assertIsNone(summarize([deal(7, 1, 5, kind=3)], 1000, NOW, 7200)['dayPct'])

    def test_summary_is_read_only_and_missing_history_is_unknown(self):
        svc = Mock()
        svc.clock.return_value = NOW
        svc.conn.server_utc_offset.return_value = (7200, 'configured')
        mt = svc.conn.ensure.return_value
        mt.account_info.return_value = Row(currency='VNC', equity=999, balance=1000)
        mt.history_deals_get.return_value = None
        self.assertEqual(capital_snapshot(svc), {'equity':999, 'at':NOW*1000})
        mt.history_deals_get.return_value = [deal(1, 5, float('nan'))]
        self.assertNotIn('losses', capital_snapshot(svc))
        mt.history_deals_get.return_value = []
        self.assertEqual(capital_snapshot(svc)['weekPct'], 0)
        self.assertEqual({call[0] for call in mt.method_calls}, {'account_info', 'history_deals_get'})
