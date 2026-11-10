import fcntl
import json
import os
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from unittest import mock

from ds9 import manage, sweep
from ds9.backup import BackupError, BackupReport
from ds9.config import Config
from ds9.manage import RemoveError, RemoveReport
from ds9.run import Result
from ds9.sweep import Action, plan_sweep, run_sweep
from ds9.tailscale_api import TailscaleAPIError
from ds9.worker import META_PATH, WorkerMeta
from tests.sticky import StickyRunner

SUFFIX = "tailxxxxxx.ts.net"
T3 = "/t3"
CFG = Config(t3_cli=T3)  # idle 4h, stopped 72h, cloud 24h
NOW = datetime(2026, 11, 2, 12, 0, 0, tzinfo=timezone.utc)
NO_FILE = Result(1, "", "cat: /home/agent/.ds9/worker.json: No such file or directory")

A = "ds9-alpha-ab12"
B = "ds9-beta-cd34"
C = "ds9-gamma-ef56"


def ago(**kw):
    return NOW - timedelta(**kw)


def ahead(**kw):
    return NOW + timedelta(**kw)


def iso(when):
    return when.strftime("%Y-%m-%dT%H:%M:%S.123456Z")


# -- the pure planner ---------------------------------------------------------


def worker(host=A, side="local", status="running", **kw):
    values = dict(host=host, sbx_name=host, side=side, status=status, busy=False, last_turn=None,
                  stopped_since=None, created_at=None, link_expires=None)
    values.update(kw)
    return values


def plan(workers=(), sources=(), templates=(), cfg=CFG):
    inventory = {"workers": list(workers), "sources": list(sources), "templates": list(templates)}
    return plan_sweep(cfg, inventory, NOW)


def kinds(actions):
    return [(a.kind, a.sbx_name) for a in actions]


class PlanStopTests(unittest.TestCase):
    def test_an_idle_running_local_worker_is_stopped(self):
        actions = plan([worker(last_turn=ago(hours=5))])
        self.assertEqual(kinds(actions), [("stop", A)])
        self.assertEqual((actions[0].host, actions[0].side), (A, "local"))
        self.assertEqual(actions[0].reason, "idle 5h (threshold 4h)")

    def test_exactly_at_the_threshold_stops(self):
        self.assertEqual(kinds(plan([worker(last_turn=ago(hours=4))])), [("stop", A)])

    def test_a_recent_turn_is_not_stopped(self):
        self.assertEqual(plan([worker(last_turn=ago(hours=3, minutes=59))]), [])

    def test_a_busy_worker_is_not_stopped_however_old_its_last_turn(self):
        self.assertEqual(plan([worker(last_turn=ago(hours=30), busy=True)]), [])

    def test_an_unknown_last_turn_is_not_stopped(self):
        self.assertEqual(plan([worker(last_turn=None)]), [])

    def test_a_cloud_worker_is_never_stopped(self):
        self.assertEqual(plan([worker(side="cloud", last_turn=ago(hours=30))]), [])

    def test_the_threshold_comes_from_config(self):
        cfg = Config(t3_cli=T3, idle_stop_hours=1)
        self.assertEqual(kinds(plan([worker(last_turn=ago(minutes=61))], cfg=cfg)), [("stop", A)])


class PlanRemoveTests(unittest.TestCase):
    def test_a_running_worker_is_never_removed(self):
        old = ago(days=30)
        workers = [
            worker(A, "local", "running", stopped_since=old, created_at=old, last_turn=ago(hours=1)),
            worker(B, "cloud", "running", stopped_since=old, created_at=old),
        ]
        self.assertEqual(plan(workers), [])

    def test_a_local_worker_stopped_past_the_threshold_is_removed(self):
        actions = plan([worker(status="stopped", stopped_since=ago(hours=80))])
        self.assertEqual(kinds(actions), [("remove", A)])
        self.assertEqual(actions[0].reason, "stopped 80h (limit 72h)")

    def test_a_worker_stopped_for_less_is_kept(self):
        self.assertEqual(plan([worker(status="stopped", stopped_since=ago(hours=71))]), [])

    def test_unknown_stopped_time_is_kept(self):
        self.assertEqual(plan([worker(status="stopped", stopped_since=None)]), [])

    def test_a_cloud_worker_past_the_ceiling_is_removed(self):
        actions = plan([worker(side="cloud", status="stopped", created_at=ago(hours=26))])
        self.assertEqual(kinds(actions), [("remove", A)])
        self.assertEqual((actions[0].side, actions[0].reason), ("cloud", "cloud age 26h (ceiling 24h)"))

    def test_a_stopped_cloud_worker_inside_the_ceiling_is_kept(self):
        self.assertEqual(plan([worker(side="cloud", status="stopped", created_at=ago(hours=23))]), [])

    def test_only_a_known_stopped_status_is_removable(self):
        for side in ("local", "cloud"):
            for status in ("exited", "starting", "creating", None, ""):
                self.assertEqual(
                    plan([worker(side=side, status=status, created_at=ago(days=9), stopped_since=ago(days=9))]),
                    [], (side, status))

    def test_a_cloud_worker_stopped_for_the_stopped_limit_is_removed_even_if_young(self):
        # created_at is unknown, but the stopped-since time is past the limit.
        actions = plan([worker(side="cloud", status="stopped", stopped_since=ago(hours=100))])
        self.assertEqual(kinds(actions), [("remove", A)])
        self.assertEqual(actions[0].reason, "stopped 100h (limit 72h)")

    def test_unknown_cloud_times_are_kept(self):
        self.assertEqual(plan([worker(side="cloud", status="stopped")]), [])

    def test_thresholds_come_from_config(self):
        cfg = Config(t3_cli=T3, stopped_max_age_hours=10, cloud_max_age_hours=5)
        workers = [worker(A, status="stopped", stopped_since=ago(hours=11)),
                   worker(B, side="cloud", status="stopped", created_at=ago(hours=6))]
        self.assertEqual(kinds(plan(workers, cfg=cfg)), [("remove", A), ("remove", B)])


class PlanLeftoverTests(unittest.TestCase):
    def test_a_move_source_is_removed(self):
        actions = plan(sources=[{"host": A, "sbx_name": A, "side": "local", "status": "stopped"}])
        self.assertEqual(kinds(actions), [("remove_source", A)])
        self.assertEqual((actions[0].side, actions[0].host), ("local", A))
        self.assertIn("cloud", actions[0].reason)

    def test_an_unused_move_template_is_removed(self):
        actions = plan(templates=[{"id": "tmpl_1", "name": "moved-%s-0123abcd4567" % A, "created_at": ago(hours=2)}])
        self.assertEqual(kinds(actions), [("remove_template", "tmpl_1")])
        self.assertEqual(actions[0].side, "cloud")

    def test_a_source_is_left_to_the_removal_of_its_cloud_worker(self):
        # remove_worker takes a worker's move sources with it.
        actions = plan(
            workers=[worker(side="cloud", status="stopped", created_at=ago(hours=30))],
            sources=[{"host": A, "sbx_name": A, "side": "local", "status": "stopped"}],
        )
        self.assertEqual(kinds(actions), [("remove", A)])

    def test_order_is_stops_then_renewals_then_removals_then_leftovers(self):
        actions = plan(
            workers=[
                worker(C, status="stopped", stopped_since=ago(hours=100)),
                worker(B, link_expires=ahead(days=2)),
                worker(A, last_turn=ago(hours=9)),
            ],
            sources=[{"host": "ds9-src-1111", "sbx_name": "ds9-src-1111", "side": "local", "status": "stopped"}],
            templates=[{"id": "tmpl_1", "name": "moved-%s-aa" % A, "created_at": ago(hours=2)}],
        )
        self.assertEqual([a.kind for a in actions],
                         ["stop", "renew", "remove", "remove_source", "remove_template"])


class PlanTemplateAgeTests(unittest.TestCase):
    NAME = "moved-%s-0123abcd4567" % A

    def test_a_template_under_an_hour_old_is_left_for_the_move_in_progress(self):
        for age in (timedelta(0), timedelta(minutes=59, seconds=59)):
            self.assertEqual(plan(templates=[{"id": "tmpl_1", "name": self.NAME, "created_at": NOW - age}]), [],
                             age)

    def test_a_template_an_hour_old_or_more_is_removed(self):
        for age in (timedelta(hours=1), timedelta(days=3)):
            self.assertEqual(kinds(plan(templates=[{"id": "tmpl_1", "name": self.NAME, "created_at": NOW - age}])),
                             [("remove_template", "tmpl_1")], age)

    def test_a_template_of_unknown_age_is_kept(self):
        self.assertEqual(plan(templates=[{"id": "tmpl_1", "name": self.NAME, "created_at": None}]), [])
        self.assertEqual(plan(templates=[{"id": "tmpl_1", "name": self.NAME}]), [])


class PlanHandMadeTests(unittest.TestCase):
    """R58: only ds9's generated worker names are ever touched."""

    def test_hand_named_sandboxes_get_no_action(self):
        old = ago(days=30)
        workers = [
            worker("ds9-tail", last_turn=old, link_expires=ago(days=1)),
            worker("ds9-bare", status="stopped", stopped_since=old),
            worker("ds9-sp1-cloud", side="cloud", status="stopped", created_at=old),
        ]
        sources = [{"host": "ds9-tail", "sbx_name": "ds9-tail", "side": "local", "status": "stopped"}]
        templates = [{"id": "tmpl_1", "name": "moved-ds9-tail-0123abcd4567", "created_at": ago(hours=2)},
                     {"id": "tmpl_2", "name": "moved-ds9-move-spike-0123abcd", "created_at": ago(hours=2)},
                     {"id": "tmpl_3", "name": "moved-", "created_at": ago(hours=2)},
                     {"id": "tmpl_4", "name": None, "created_at": ago(hours=2)}]
        self.assertEqual(plan(workers, sources, templates), [])

    def test_a_generated_name_is_acted_on(self):
        self.assertEqual(kinds(plan([worker("ds9-workbook-ab12", last_turn=ago(hours=9))])),
                         [("stop", "ds9-workbook-ab12")])

    def test_a_template_of_a_generated_name_is_acted_on(self):
        for name in ("moved-ds9-workbook-ab12-0123abcd4567", "moved-ds9-workbook-ab12"):
            self.assertEqual(kinds(plan(templates=[{"id": "tmpl_1", "name": name, "created_at": ago(hours=2)}])),
                             [("remove_template", "tmpl_1")], name)


class PlanSameHostTests(unittest.TestCase):
    def test_a_host_that_is_a_local_worker_and_a_cloud_sandbox_is_left_alone(self):
        warnings = []
        workers = [worker(A, "local", "running", last_turn=ago(hours=9)),
                   worker(A, "cloud", "stopped", created_at=ago(hours=30))]
        actions = plan_sweep(CFG, {"workers": workers, "sources": [], "templates": []}, NOW, warnings.append)
        self.assertEqual(kinds(actions), [("stop", A)])  # only the local idle stop
        self.assertEqual(warnings, ["%s is both a local worker and a cloud sandbox; leaving both" % A])

    def test_no_source_removal_for_such_a_host(self):
        workers = [worker(A, "local", "running"), worker(A, "cloud", "running")]
        sources = [{"host": A, "sbx_name": A, "side": "local", "status": "stopped"}]
        self.assertEqual(plan(workers, sources), [])

    def test_other_hosts_are_unaffected(self):
        workers = [worker(A, "local", "running"), worker(B, "cloud", "stopped", created_at=ago(hours=30))]
        self.assertEqual(kinds(plan(workers)), [("remove", B)])


class PlanRenewTests(unittest.TestCase):
    def test_a_link_expiring_within_a_week_is_renewed(self):
        actions = plan([worker(link_expires=ahead(days=3))])
        self.assertEqual(kinds(actions), [("renew", A)])
        self.assertEqual(actions[0].reason, "link expires in 3d (renewing within 7d)")

    def test_a_link_with_more_than_a_week_left_is_not(self):
        self.assertEqual(plan([worker(link_expires=ahead(days=7, minutes=1))]), [])

    def test_an_expired_link_is_renewed(self):
        actions = plan([worker(link_expires=ago(days=2))])
        self.assertEqual(kinds(actions), [("renew", A)])
        self.assertEqual(actions[0].reason, "link expired 2d ago")

    def test_a_cloud_worker_that_is_running_is_renewed_too(self):
        self.assertEqual(kinds(plan([worker(side="cloud", link_expires=ahead(days=1))])), [("renew", A)])

    def test_a_stopped_worker_is_not_renewed(self):
        # Pairing would start it.
        self.assertEqual(plan([worker(status="stopped", link_expires=ahead(days=1))]), [])

    def test_a_worker_stopped_in_this_plan_is_not_renewed(self):
        actions = plan([worker(last_turn=ago(hours=9), link_expires=ahead(days=1))])
        self.assertEqual(kinds(actions), [("stop", A)])

    def test_no_link_or_unknown_expiry_is_left_alone(self):
        self.assertEqual(plan([worker(link_expires=None)]), [])


# -- running a sweep ----------------------------------------------------------


def meta(name, **kw):
    values = dict(host=name, owner="dylan", repo="dgoings/workbook", branch="ds9/" + name,
                  created_at="2026-11-01T00:00:00Z", project_id="proj-" + name)
    values.update(kw)
    return WorkerMeta(**values)


def ok(stdout=""):
    return Result(0, stdout, "")


def row(name, status="running", created=None, **kw):
    return dict(name=name, status=status, created_at=iso(created or ago(hours=2)), **kw)


def thread(status="idle", updated=None):
    return {"threadId": "t-1", "status": status, "updatedAt": iso(updated or ago(hours=1))}


def env(host, expires=None, suffix=SUFFIX):
    return {"environmentId": "env-" + host, "label": host, "urls": ["https://%s.%s" % (host, suffix)],
            "status": "reachable", "expiresAt": iso(expires or ahead(days=30))}


def exec_prefix(side, name):
    return (["sbx", "--cloud"] if side == "cloud" else ["sbx"]) + ["exec", name, "--"]


class SpyRunner(StickyRunner):
    def __init__(self, answers=None):
        super().__init__(answers)
        self.timeouts = {}

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None):
        self.timeouts[tuple(argv)] = timeout
        return super().run(argv, input=input, check=check, cwd=cwd, env=env, timeout=timeout)


def world(local=(), cloud=(), templates=(), envs=(), metas=None, threads=None, extra=(), runner=SpyRunner):
    """``metas`` maps a local running name to its WorkerMeta (default: one with a project);
    ``threads`` maps a name to a list of thread rows or a Result."""
    answers = list(extra) + [
        (["tailscale", "status", "--json"],
         ok(json.dumps({"Self": {"DNSName": "hub.%s." % SUFFIX, "UserID": 1}, "MagicDNSSuffix": SUFFIX,
                        "BackendState": "Running"}))),
        ([T3, "environment", "list"], ok(json.dumps(list(envs)))),
        (["sbx", "ls"], ok(json.dumps(list(local)))),
        (["sbx", "--cloud", "ls"], ok(json.dumps(list(cloud)))),
        (["sbx", "--cloud", "template", "ls"], ok(json.dumps(list(templates)))),
    ]
    metas = {} if metas is None else metas
    for r in local:
        if r["status"] != "running":
            continue
        name = r["name"]
        if name in metas:
            m = metas[name]
            answers.append((exec_prefix("local", name) + ["cat", META_PATH], ok(m.to_json()) if m else NO_FILE))
        else:
            answers.append((exec_prefix("local", name) + ["cat", META_PATH], ok(meta(name).to_json())))
        listing = (threads or {}).get(name)
        if listing is not None:
            answers.append((exec_prefix("local", name) + ["t3", "thread", "list"],
                            listing if isinstance(listing, Result) else ok(json.dumps(listing))))
    for side, rows in (("local", local), ("cloud", cloud)):
        for r in rows:
            if r["status"] == "running":
                answers.append((exec_prefix(side, r["name"]), NO_FILE))
    return runner(answers)


class FakeAPI:
    def __init__(self, error=None):
        self.error = error
        self.freed = []

    def list_sbx_nodes(self):
        raise AssertionError("the sweep does not need the node list")

    def free_hostname(self, hostname):
        if self.error is not None:
            raise self.error
        self.freed.append(hostname)
        return ["node-1"]


_HOME = tempfile.TemporaryDirectory()


def tearDownModule():
    _HOME.cleanup()


def sweep_(runner, api=None, dry_run=False, cfg=CFG, home=None):
    return run_sweep(cfg, runner, api or FakeAPI(), dry_run=dry_run, now=NOW, home=home or _HOME.name)


def by_kind(result, kind):
    return [a for a in result.actions if a.kind == kind]


class IdleStopTests(unittest.TestCase):
    def test_an_idle_worker_is_stopped_from_its_threads(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=5)), thread(updated=ago(hours=9))]})
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.sbx_name, a.done, a.error) for a in result.actions],
                         [("stop", A, True, None)])
        self.assertEqual(result.actions[0].reason, "idle 5h (threshold 4h)")
        self.assertEqual(len(runner.called("sbx", "stop", A)), 1)
        # The listing used the worker's project id, inside the sandbox.
        listing = exec_prefix("local", A) + ["t3", "thread", "list", "--project", "proj-" + A, "--json"]
        self.assertEqual(len(runner.called(*listing)), 1)

    def test_the_in_sandbox_calls_are_bounded(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=5))]})
        sweep_(runner)
        listing = exec_prefix("local", A) + ["t3", "thread", "list", "--project", "proj-" + A, "--json"]
        self.assertIsNotNone(runner.timeouts[tuple(listing)])
        self.assertEqual(runner.timeouts[tuple(exec_prefix("local", A) + ["cat", META_PATH])], 15)

    def test_a_running_thread_means_busy(self):
        runner = world(local=[row(A)], threads={A: [thread("running", ago(hours=1)), thread(updated=ago(hours=20))]})
        result = sweep_(runner)
        self.assertEqual(result.actions, [])
        self.assertEqual(runner.called("sbx", "stop"), [])

    def test_a_running_thread_with_an_old_update_still_means_busy(self):
        runner = world(local=[row(A)], threads={A: [thread("running", ago(hours=20))]})
        self.assertEqual(sweep_(runner).actions, [])

    def test_a_recent_turn_is_not_stopped(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=1))]})
        self.assertEqual(sweep_(runner).actions, [])

    def assert_kept_with_a_warning(self, runner):
        result = sweep_(runner)
        self.assertEqual(result.actions, [])
        self.assertEqual(runner.called("sbx", "stop"), [])
        self.assertEqual(len(result.warnings), 1, result.warnings)
        self.assertIn(A, result.warnings[0])

    def test_no_worker_json_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], metas={A: None}))

    def test_no_project_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], metas={A: meta(A, project_id=None)}))

    def test_a_failed_listing_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], threads={A: Result(1, "", "t3 broke")}))

    def test_a_timed_out_listing_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], threads={A: Result(124, "", "timed out after 30s")}))

    def test_an_empty_listing_counts_from_when_the_worker_was_created(self):
        created = iso(ago(hours=9))
        runner = world(local=[row(A)], threads={A: []}, metas={A: meta(A, created_at=created)})
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.reason) for a in result.actions], [("stop", "idle 9h (threshold 4h)")])
        self.assertEqual(result.warnings, [])

    def test_a_young_worker_with_no_threads_is_kept_quietly(self):
        runner = world(local=[row(A)], threads={A: []}, metas={A: meta(A, created_at=iso(ago(hours=1)))})
        result = sweep_(runner)
        self.assertEqual((result.actions, result.warnings), ([], []))

    def test_an_empty_listing_with_no_usable_creation_time_means_unknown(self):
        self.assert_kept_with_a_warning(
            world(local=[row(A)], threads={A: []}, metas={A: meta(A, created_at="soon")}))

    def test_unparseable_output_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], threads={A: Result(0, "not json", "")}))

    def test_an_unparseable_time_means_unknown(self):
        bad = {"threadId": "t", "status": "idle", "updatedAt": "last tuesday"}
        self.assert_kept_with_a_warning(world(local=[row(A)], threads={A: [thread(updated=ago(hours=9)), bad]}))

    def test_a_missing_time_means_unknown(self):
        self.assert_kept_with_a_warning(world(local=[row(A)], threads={A: [{"threadId": "t", "status": "idle"}]}))

    def test_a_cloud_worker_is_never_stopped(self):
        runner = world(cloud=[row(A)])
        self.assertEqual(sweep_(runner).actions, [])
        self.assertEqual(runner.called("sbx", "--cloud", "stop"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "exec", A, "--", "t3"), [])

    def test_a_failed_stop_is_recorded_and_the_sweep_goes_on(self):
        runner = world(
            local=[row(A), row(B)],
            threads={A: [thread(updated=ago(hours=9))], B: [thread(updated=ago(hours=9))]},
            extra=[(["sbx", "stop", A], Result(1, "", "busy"))],
        )
        result = sweep_(runner)
        by_name = {a.sbx_name: a for a in result.actions}
        self.assertFalse(by_name[A].done)
        self.assertIn("busy", by_name[A].error)
        self.assertTrue(by_name[B].done)
        self.assertTrue(any(A in w for w in result.warnings))


class HandMadeSandboxTests(unittest.TestCase):
    def test_hand_named_sandboxes_are_never_stopped_backed_up_or_removed(self):
        old = iso(ago(days=30))
        runner = world(
            local=[row("ds9-tail", "running", last_used_at=old),
                   row("ds9-bare", "stopped", last_used_at=old),
                   row("ds9-move-spike", "stopped", last_used_at=old)],
            cloud=[row("ds9-tail", "running", created=ago(days=30)),
                   row("ds9-sp1-cloud", "stopped", created=ago(days=30), expires_at=old, template="tmpl_s")],
            templates=[{"id": "tmpl_h", "name": "moved-ds9-tail-0123abcd4567", "created_at": iso(ago(hours=2))},
                       {"id": "tmpl_s", "name": "moved-ds9-sp1-cloud-0123abcd4567", "created_at": iso(ago(hours=2))}],
            envs=[env("ds9-tail", expires=ago(days=1))],
            threads={"ds9-tail": [thread(updated=ago(hours=30))]},
        )
        remove = mock.Mock()
        link = mock.Mock()
        with mock.patch.object(sweep, "remove_worker", remove), mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual(result.actions, [])
        remove.assert_not_called()
        link.assert_not_called()
        for prefix in (("sbx", "stop"), ("sbx", "rm"), ("sbx", "--cloud", "stop"), ("sbx", "--cloud", "rm"),
                       ("sbx", "--cloud", "template", "rm"), (T3, "environment", "unlink")):
            self.assertEqual(runner.called(*prefix), [], prefix)

    def test_a_hand_named_sandbox_is_not_read_for_idleness(self):
        runner = world(local=[row("ds9-tail", "running")], threads={"ds9-tail": [thread(updated=ago(hours=30))]})
        sweep_(runner)
        self.assertEqual(runner.called("sbx", "exec", "ds9-tail", "--", "t3"), [])


class RemovalTests(unittest.TestCase):
    def run_with(self, runner, remove, **kw):
        with mock.patch.object(sweep, "remove_worker", remove):
            return sweep_(runner, **kw)

    def test_a_long_stopped_local_worker_goes_through_remove_worker_without_force(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=100)))])
        remove = mock.Mock(return_value=RemoveReport(A, removed=["local sandbox " + A]))
        api = FakeAPI()
        result = self.run_with(runner, remove, api=api)
        self.assertEqual([(a.kind, a.done, a.error) for a in result.actions], [("remove", True, None)])
        self.assertEqual(result.actions[0].reason, "stopped 100h (limit 72h)")
        args, kwargs = remove.call_args
        self.assertEqual((args[0], args[2], args[3]), (CFG, api, A))
        self.assertFalse(kwargs["force"])

    def test_a_stopped_local_worker_without_a_time_is_kept_with_a_warning(self):
        for last_used in (None, "yesterday"):
            kw = {} if last_used is None else {"last_used_at": last_used}
            runner = world(local=[row(A, "stopped", **kw)])
            remove = mock.Mock()
            result = self.run_with(runner, remove)
            self.assertEqual(result.actions, [], last_used)
            remove.assert_not_called()
            self.assertEqual(len(result.warnings), 1, last_used)
            self.assertIn(A, result.warnings[0])

    def test_a_stopped_local_worker_stopped_recently_is_kept_quietly(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=2)))])
        result = self.run_with(runner, mock.Mock())
        self.assertEqual((result.actions, result.warnings), ([], []))

    def test_a_cloud_worker_past_its_ceiling_is_removed(self):
        runner = world(cloud=[row(A, "stopped", created=ago(hours=30), expires_at=iso(ago(hours=22)))])
        remove = mock.Mock(return_value=RemoveReport(A, removed=["cloud sandbox " + A]))
        result = self.run_with(runner, remove)
        self.assertEqual([(a.kind, a.side) for a in result.actions], [("remove", "cloud")])
        self.assertEqual(result.actions[0].reason, "cloud age 30h (ceiling 24h)")

    def test_cloud_age_counts_from_the_cloud_copys_own_creation(self):
        # A move starts a fresh 24h: the moved copy was created an hour ago.
        runner = world(cloud=[row(A, "stopped", created=ago(hours=1), expires_at=iso(ago(minutes=5)))])
        self.assertEqual(self.run_with(runner, mock.Mock()).actions, [])

    def test_stopped_for_counts_from_the_expiry_when_it_is_past(self):
        runner = world(cloud=[row(A, "stopped", created=ago(hours=200), expires_at=iso(ago(hours=80)))])
        remove = mock.Mock(return_value=RemoveReport(A, removed=["cloud sandbox " + A]))
        result = self.run_with(runner, remove)
        self.assertEqual(result.actions[0].reason, "stopped 80h (limit 72h)")

    def test_a_cloud_worker_with_no_usable_creation_time_is_kept_with_a_warning(self):
        runner = world(cloud=[dict(name=A, status="stopped", created_at="soon")])
        remove = mock.Mock()
        result = self.run_with(runner, remove)
        self.assertEqual(result.actions, [])
        remove.assert_not_called()
        self.assertEqual(len(result.warnings), 1)
        self.assertIn(A, result.warnings[0])

    def test_a_running_worker_is_never_removed_however_old(self):
        runner = world(
            local=[row(A, "running", created=ago(days=40), last_used_at=iso(ago(days=40)))],
            cloud=[row(B, "running", created=ago(days=40), expires_at=iso(ago(days=39)))],
            threads={A: [thread(updated=ago(minutes=5))]},
        )
        remove = mock.Mock()
        result = self.run_with(runner, remove)
        remove.assert_not_called()
        self.assertEqual(result.actions, [])
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])

    def test_a_move_source_is_removed_without_remove_worker_backup_or_unlink(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=2)))],
                       cloud=[row(A, "running", created=ago(hours=2))])
        remove = mock.Mock()
        result = self.run_with(runner, remove)
        remove.assert_not_called()
        self.assertEqual([(a.kind, a.side, a.sbx_name, a.done) for a in result.actions],
                         [("remove_source", "local", A, True)])
        self.assertEqual(len(runner.called("sbx", "rm", "--force", A)), 1)
        # Nothing else changed: no cloud removal, no unlinking, no node deletion, no backup.
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        self.assertEqual(runner.called(T3, "environment", "unlink"), [])
        self.assertEqual([c for c in runner.calls if c[0][:3] == ["sbx", "exec", A]], [])
        self.assertEqual([c for c in runner.calls if c[0][0] == "git"], [])

    def test_removing_a_source_leaves_the_live_cloud_worker_and_its_node_alone(self):
        runner = world(local=[row(A, "stopped")], cloud=[row(A, "running")], envs=[env(A)])
        api = FakeAPI()
        result = sweep_(runner, api=api)
        self.assertEqual([a.kind for a in result.actions], ["remove_source"])
        self.assertEqual(api.freed, [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])

    def test_an_unused_move_template_is_removed(self):
        runner = world(templates=[{"id": "tmpl_old", "name": "moved-%s-0123abcd4567" % A, "created_at": iso(ago(hours=2))}])
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.sbx_name, a.side, a.done) for a in result.actions],
                         [("remove_template", "tmpl_old", "cloud", True)])
        self.assertEqual(len(runner.called("sbx", "--cloud", "template", "rm", "--force", "tmpl_old")), 1)

    def test_a_young_or_undated_template_is_kept_and_an_old_one_removed(self):
        runner = world(templates=[
            {"id": "tmpl_young", "name": "moved-%s-0123abcd4567" % A, "created_at": iso(ago(minutes=30))},
            {"id": "tmpl_undated", "name": "moved-%s-0123abcd4567" % B},
            {"id": "tmpl_bad", "name": "moved-%s-0123abcd4567" % B, "created_at": "yesterday"},
            {"id": "tmpl_old", "name": "moved-%s-0123abcd4567" % C, "created_at": iso(ago(hours=2))},
        ])
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.sbx_name) for a in result.actions], [("remove_template", "tmpl_old")])
        self.assertEqual(result.warnings, [])
        self.assertEqual([c[0][-1] for c in runner.called("sbx", "--cloud", "template", "rm")], ["tmpl_old"])

    def test_a_template_a_sandbox_uses_is_kept(self):
        runner = world(cloud=[row(A, "running", template="tmpl_used")],
                       templates=[{"id": "tmpl_used", "name": "moved-%s-0123abcd4567" % A, "created_at": iso(ago(hours=2))}])
        self.assertEqual(sweep_(runner).actions, [])

    def test_a_removal_error_skips_that_worker_and_names_it(self):
        old = iso(ago(hours=100))
        runner = world(local=[row(A, "stopped", last_used_at=old), row(B, "stopped", last_used_at=old)])

        def fake_remove(cfg, runner_, api, host, *, force=False, warn=None):
            if host == A:
                raise RemoveError("could not back up %s: no network\nNothing was removed." % host)
            return RemoveReport(host, removed=["local sandbox " + host])

        result = self.run_with(runner, mock.Mock(side_effect=fake_remove))
        by_name = {a.sbx_name: a for a in result.actions}
        self.assertFalse(by_name[A].done)
        self.assertIn("no network", by_name[A].error)
        self.assertTrue(by_name[B].done)
        self.assertEqual(len([w for w in result.warnings if A in w]), 1)
        self.assertEqual([w for w in result.warnings if B in w], [])

    def test_a_backup_failure_skips_only_that_worker_end_to_end(self):
        old = iso(ago(hours=100))
        runner = world(local=[row(A, "stopped", last_used_at=old), row(B, "stopped", last_used_at=old)])

        def backup(runner_, sbx, name, **kw):
            if name == A:
                raise BackupError("/home/agent/w", "no network")
            return BackupReport()

        api = FakeAPI()
        with mock.patch.object(manage, "backup_worker", mock.Mock(side_effect=backup)):
            result = sweep_(runner, api=api)
        self.assertEqual(runner.called("sbx", "rm", "--force", A), [])
        self.assertEqual(len(runner.called("sbx", "rm", "--force", B)), 1)
        self.assertEqual(api.freed, [B])
        by_name = {a.sbx_name: a for a in result.actions}
        self.assertFalse(by_name[A].done)
        self.assertTrue(by_name[B].done)
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_report_with_failed_steps_is_a_warning(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=100)))])
        report = RemoveReport(A, removed=["local sandbox " + A], failed=["tailnet node for %s: boom" % A])
        result = self.run_with(runner, mock.Mock(return_value=report))
        action = result.actions[0]
        self.assertFalse(action.done)
        self.assertIn("tailnet node", action.error)
        self.assertEqual(len([w for w in result.warnings if A in w and "tailnet node" in w]), 1)

    def test_a_report_where_the_sandbox_stayed_is_not_done(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=100)))])
        report = RemoveReport(A, failed=["local sandbox %s: denied" % A])
        result = self.run_with(runner, mock.Mock(return_value=report))
        self.assertFalse(result.actions[0].done)
        self.assertIn("denied", result.actions[0].error)

    def test_a_cloud_removal_end_to_end_frees_the_node_unlinks_and_removes_the_template(self):
        runner = world(
            cloud=[row(A, "stopped", created=ago(hours=30), template="tmpl_1")],
            templates=[{"id": "tmpl_1", "name": "moved-%s-0123abcd4567" % A, "created_at": iso(ago(hours=2))}],
            envs=[env(A)],
        )
        api = FakeAPI()
        with mock.patch.object(manage, "backup_worker", mock.Mock(return_value=BackupReport())) as backup:
            result = sweep_(runner, api=api)
        backup.assert_called_once()
        self.assertEqual(api.freed, [A])
        self.assertEqual(len(runner.called(T3, "environment", "unlink", "env-" + A)), 1)
        self.assertEqual(len(runner.called("sbx", "--cloud", "rm", "--force", A)), 1)
        self.assertEqual(len(runner.called("sbx", "--cloud", "template", "rm", "--force", "tmpl_1")), 1)
        self.assertEqual([(a.kind, a.done, a.error) for a in result.actions], [("remove", True, None)])

    def test_a_removed_cloud_worker_takes_its_source_with_it_once(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=2)))],
                       cloud=[row(A, "stopped", created=ago(hours=30))])
        with mock.patch.object(manage, "backup_worker", mock.Mock(return_value=BackupReport())):
            result = sweep_(runner)
        self.assertEqual([a.kind for a in result.actions], ["remove"])
        self.assertEqual(len(runner.called("sbx", "rm", "--force", A)), 1)


class RenewTests(unittest.TestCase):
    def test_a_link_expiring_soon_is_renewed_with_link(self):
        runner = world(local=[row(A)], envs=[env(A, expires=ahead(days=3))],
                       threads={A: [thread(updated=ago(hours=1))]})
        link = mock.Mock(return_value="env-" + A)
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual([(a.kind, a.host, a.done) for a in result.actions], [("renew", A, True)])
        link.assert_called_once_with(CFG, mock.ANY, A)

    def test_a_link_with_time_left_is_not_renewed(self):
        runner = world(local=[row(A)], envs=[env(A, expires=ahead(days=20))],
                       threads={A: [thread(updated=ago(hours=1))]})
        link = mock.Mock()
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual(result.actions, [])
        link.assert_not_called()

    def test_a_stopped_worker_is_not_renewed(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=2)))], envs=[env(A, expires=ahead(days=1))])
        link = mock.Mock()
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual(result.actions, [])
        link.assert_not_called()

    def test_a_failed_renewal_is_a_warning(self):
        runner = world(local=[row(A), row(B)], envs=[env(A, expires=ahead(days=1)), env(B, expires=ahead(days=1))],
                       threads={A: [thread(updated=ago(hours=1))], B: [thread(updated=ago(hours=1))]})
        link = mock.Mock(side_effect=[RuntimeError("pairing failed"), "env-" + B])
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual([(a.sbx_name, a.done) for a in result.actions], [(A, False), (B, True)])
        self.assertIn("pairing failed", result.actions[0].error)
        self.assertEqual(len([w for w in result.warnings if A in w]), 1)

    def test_a_worker_that_stopped_before_its_renewal_is_not_renewed(self):
        # The survey saw it running; by the action it is stopped, and `link` would start it.
        listings = [ok(json.dumps([row(A)])), ok(json.dumps([row(A)])),
                    ok(json.dumps([row(A, "stopped", last_used_at=iso(ago(hours=1)))]))]
        runner = world(local=[row(A)], envs=[env(A, expires=ahead(days=1))],
                       threads={A: [thread(updated=ago(hours=1))]},
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        link = mock.Mock()
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        link.assert_not_called()
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("renew", False)])
        self.assertIn("stopped now", result.actions[0].error)
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_worker_gone_before_its_renewal_is_not_renewed(self):
        listings = [ok(json.dumps([row(A)])), ok(json.dumps([row(A)])), ok("[]")]
        runner = world(local=[row(A)], envs=[env(A, expires=ahead(days=1))],
                       threads={A: [thread(updated=ago(hours=1))]},
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        link = mock.Mock()
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        link.assert_not_called()
        self.assertIn("gone", result.actions[0].error)

    def test_a_worker_idle_stopped_in_this_sweep_is_not_renewed(self):
        runner = world(local=[row(A)], envs=[env(A, expires=ahead(days=1))],
                       threads={A: [thread(updated=ago(hours=9))]})
        link = mock.Mock()
        with mock.patch.object(sweep, "link", link):
            result = sweep_(runner)
        self.assertEqual([a.kind for a in result.actions], ["stop"])
        link.assert_not_called()


class RecheckTests(unittest.TestCase):
    """State can change between the survey and the action."""

    def test_a_cloud_removal_never_reaches_a_running_local_sandbox_of_the_same_host(self):
        # remove_worker resolves a host to its running local sandbox first.
        runner = world(local=[row(A, "running")], cloud=[row(A, "stopped", created=ago(hours=30))],
                       threads={A: [thread(updated=ago(hours=1))]})
        remove = mock.Mock()
        with mock.patch.object(sweep, "remove_worker", remove):
            result = sweep_(runner)
        remove.assert_not_called()
        self.assertEqual(result.actions, [])  # the plan leaves both alone
        self.assertTrue(any(A in w for w in result.warnings))
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])

    def test_the_same_with_the_real_remove_worker(self):
        runner = world(local=[row(A, "running")], cloud=[row(A, "stopped", created=ago(hours=30))],
                       threads={A: [thread(updated=ago(hours=1))]})
        backup = mock.Mock(return_value=BackupReport())
        with mock.patch.object(manage, "backup_worker", backup):
            result = sweep_(runner)
        backup.assert_not_called()
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_worker_that_started_again_is_not_removed(self):
        # The survey saw it stopped; by the action it is running.
        old = iso(ago(hours=100))
        listings = [ok(json.dumps([row(A, "stopped", last_used_at=old)])),
                    ok(json.dumps([row(A, "running", last_used_at=old)]))]
        runner = world(local=[row(A, "stopped", last_used_at=old)],
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        remove = mock.Mock()
        with mock.patch.object(sweep, "remove_worker", remove):
            result = sweep_(runner)
        remove.assert_not_called()
        self.assertFalse(result.actions[0].done)
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_source_that_is_running_again_is_not_removed(self):
        listings = [ok(json.dumps([row(A, "stopped")])), ok(json.dumps([row(A, "stopped")])),
                    ok(json.dumps([row(A, "running")]))]
        runner = world(local=[row(A, "stopped")], cloud=[row(A, "running")],
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("remove_source", False)])
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_worker_that_stopped_by_itself_is_not_stopped_again(self):
        listings = [ok(json.dumps([row(A, "running")])), ok(json.dumps([row(A, "running")])),
                    ok(json.dumps([row(A, "stopped")]))]
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=9))]},
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        result = sweep_(runner)
        self.assertEqual(runner.called("sbx", "stop"), [])
        self.assertFalse(result.actions[0].done)

    def test_a_vanished_sandbox_is_skipped(self):
        listings = [ok(json.dumps([row(A, "stopped", last_used_at=iso(ago(hours=100)))])),
                    ok(json.dumps([row(A, "stopped", last_used_at=iso(ago(hours=100)))])), ok("[]")]
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=100)))],
                       extra=[(["sbx", "ls"], lambda argv, stdin: listings.pop(0) if len(listings) > 1 else listings[0])])
        remove = mock.Mock()
        with mock.patch.object(sweep, "remove_worker", remove):
            result = sweep_(runner)
        remove.assert_not_called()
        self.assertIn("gone", result.actions[0].error)


class SameHostTests(unittest.TestCase):
    """An idle local worker and an old cloud copy of one host."""

    def stateful_world(self, cloud_rows):
        state = {"stopped": False}
        local = lambda argv, stdin: ok(json.dumps([row(A, "stopped" if state["stopped"] else "running")]))

        def stop(argv, stdin):
            state["stopped"] = True
            return ok()

        return world(local=[row(A)], cloud=cloud_rows, threads={A: [thread(updated=ago(hours=9))]},
                     extra=[(["sbx", "stop", A], stop), (["sbx", "ls"], local)])

    def test_the_sweep_stops_the_local_worker_and_removes_neither(self):
        runner = self.stateful_world([row(A, "stopped", created=ago(hours=30))])
        backup = mock.Mock(return_value=BackupReport())
        with mock.patch.object(manage, "backup_worker", backup):
            result = sweep_(runner)
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("stop", True)])
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        backup.assert_not_called()
        self.assertTrue(any(A in w and "both" in w for w in result.warnings))

    def test_a_later_removal_for_a_host_already_stopped_is_skipped(self):
        # Even if a plan had both (it can't now): after the stop, find_worker sees a stopped local
        # with a cloud twin and would resolve the removal to the cloud copy; remove_worker would
        # then rm the local one as a move source.
        runner = self.stateful_world([row(A, "stopped", created=ago(hours=30))])
        stop = Action("stop", A, A, "local", "idle 9h (threshold 4h)")
        remove = Action("remove", A, A, "cloud", "cloud age 30h (ceiling 24h)")
        backup = mock.Mock(return_value=BackupReport())
        with mock.patch.object(sweep, "plan_sweep", return_value=[stop, remove]), \
                mock.patch.object(manage, "backup_worker", backup):
            result = sweep_(runner)
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("stop", True), ("remove", False)])
        self.assertIn("already acted on", result.actions[1].error)
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        backup.assert_not_called()
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_source_for_a_host_already_acted_on_is_skipped(self):
        runner = world(local=[row(A, "stopped")], cloud=[row(A, "running")])
        first = Action("renew", A, A, "cloud", "x")
        source = Action("remove_source", A, A, "local", "y")
        with mock.patch.object(sweep, "plan_sweep", return_value=[first, source]), \
                mock.patch.object(sweep, "link", mock.Mock()):
            result = sweep_(runner)
        self.assertEqual([a.done for a in result.actions], [True, False])
        self.assertEqual(runner.called("sbx", "rm"), [])


class SourceRecheckTests(unittest.TestCase):
    def test_a_source_whose_cloud_copy_has_gone_is_not_removed(self):
        calls = {"n": 0}

        def cloud(argv, stdin):
            calls["n"] += 1  # the survey, the raw listing, then the recheck
            return ok(json.dumps([row(A, "running")] if calls["n"] <= 2 else []))

        runner = world(local=[row(A, "stopped")], cloud=[row(A, "running")],
                       extra=[(["sbx", "--cloud", "ls"], cloud)])
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("remove_source", False)])
        self.assertIn("no cloud copy", result.actions[0].error)
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertTrue(any(A in w for w in result.warnings))

    def test_a_stopped_cloud_copy_still_counts(self):
        runner = world(local=[row(A, "stopped")], cloud=[row(A, "stopped", created=ago(hours=1))])
        result = sweep_(runner)
        self.assertEqual([(a.kind, a.done) for a in result.actions], [("remove_source", True)])


class BoundedCallTests(unittest.TestCase):
    def test_host_calls_without_a_timeout_get_one(self):
        runner = world(local=[row(A, "stopped")], cloud=[row(A, "running")])
        sweep_(runner)
        self.assertEqual(runner.timeouts[("sbx", "rm", "--force", A)], 300)
        self.assertEqual(runner.timeouts[("sbx", "ls", "--json")], 60)
        self.assertEqual(runner.timeouts[("sbx", "--cloud", "ls", "--json")], 60)
        self.assertEqual(runner.timeouts[("sbx", "--cloud", "template", "ls", "--json")], 60)
        self.assertEqual(runner.timeouts[("tailscale", "status", "--json")], 60)
        self.assertEqual(runner.timeouts[(T3, "environment", "list", "--json")], 60)

    def test_stop_and_template_removal_are_bounded_too(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=9))]},
                       templates=[{"id": "tmpl_old", "name": "moved-%s-0123abcd4567" % B, "created_at": iso(ago(hours=2))}])
        sweep_(runner)
        self.assertEqual(runner.timeouts[("sbx", "stop", A)], 300)
        self.assertEqual(runner.timeouts[("sbx", "--cloud", "template", "rm", "--force", "tmpl_old")], 300)

    def test_a_timeout_is_that_steps_failure_and_a_warning(self):
        runner = world(local=[row(A), row(B)],
                       threads={A: [thread(updated=ago(hours=9))], B: [thread(updated=ago(hours=9))]},
                       extra=[(["sbx", "stop", A], Result(124, "", "timed out after 300s"))])
        result = sweep_(runner)
        by_name = {a.sbx_name: a for a in result.actions}
        self.assertFalse(by_name[A].done)
        self.assertIn("timed out", by_name[A].error)
        self.assertTrue(by_name[B].done)
        self.assertTrue(any(A in w and "timed out" in w for w in result.warnings))

    def test_an_explicit_timeout_is_kept(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=1))]})
        sweep_(runner)
        self.assertEqual(runner.timeouts[tuple(exec_prefix("local", A) + ["cat", META_PATH])], 15)


class LockTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name

    def hold(self):
        held = open(os.path.join(self.home, "sweep.lock"), "a")
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.addCleanup(held.close)
        return held

    def test_a_held_lock_means_no_work_and_a_message(self):
        self.hold()
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=9))]})
        result = sweep_(runner, home=self.home)
        self.assertEqual(runner.calls, [])
        self.assertEqual(result.actions, [])
        self.assertEqual(result.text(), "another sweep is running")
        self.assertEqual(result.to_dict(), {"actions": [], "warnings": ["another sweep is running"]})

    def test_the_lock_is_released_after_a_sweep(self):
        sweep_(world(), home=self.home)
        self.hold()  # would fail if the sweep still held it

    def test_the_lock_is_released_when_the_sweep_fails(self):
        runner = world(extra=[(["sbx", "ls"], Result(1, "", "no daemon"))])
        with self.assertRaises(Exception):
            sweep_(runner, home=self.home)
        self.hold()

    def test_a_dry_run_takes_no_lock(self):
        self.hold()
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=9))]})
        result = sweep_(runner, home=self.home, dry_run=True)
        self.assertEqual([a.kind for a in result.actions], ["stop"])
        self.assertFalse(result.locked)

    def test_the_lock_lives_in_the_ds9_home(self):
        sweep_(world(), home=self.home)
        self.assertTrue(os.path.exists(os.path.join(self.home, "sweep.lock")))


def is_read(argv):
    """True for the listing and read-only calls a dry run may make."""
    if argv[:2] == ["tailscale", "status"] or argv[:2] == [T3, "environment"] and argv[2] == "list":
        return True
    rest = argv[2:] if argv[:2] == ["sbx", "--cloud"] else argv[1:] if argv[:1] == ["sbx"] else None
    if rest is None:
        return False
    if rest[:1] == ["ls"] or rest[:2] == ["template", "ls"]:
        return True
    return rest[:1] == ["exec"] and rest[2] == "--" and (rest[3] == "cat" or rest[3:6] == ["t3", "thread", "list"])


class DryRunTests(unittest.TestCase):

    def busy_world(self):
        return world(
            local=[row(A), row(B, "stopped", last_used_at=iso(ago(hours=100))),
                   row(C, "stopped", last_used_at=iso(ago(hours=1)))],
            cloud=[row(C, "running"), row("ds9-delta-0a1b", "stopped", created=ago(hours=40))],
            templates=[{"id": "tmpl_old", "name": "moved-%s-0123abcd4567" % C, "created_at": iso(ago(hours=2))}],
            envs=[env(A, expires=ahead(days=1))],
            threads={A: [thread(updated=ago(hours=9))]},
        )

    def test_a_dry_run_plans_but_makes_no_state_changing_call(self):
        runner = self.busy_world()
        api = FakeAPI()
        remove = mock.Mock()
        link = mock.Mock()
        with mock.patch.object(sweep, "remove_worker", remove), mock.patch.object(sweep, "link", link):
            result = sweep_(runner, api=api, dry_run=True)
        self.assertEqual([a.kind for a in result.actions],
                         ["stop", "remove", "remove", "remove_source", "remove_template"])
        self.assertTrue(all(not a.done and a.error is None for a in result.actions))
        remove.assert_not_called()
        link.assert_not_called()
        self.assertEqual(api.freed, [])
        for argv, _ in runner.calls:
            self.assertTrue(is_read(argv), "not a read: %r" % argv)

    def test_a_dry_run_reads_the_same_state_a_real_run_does(self):
        dry = self.busy_world()
        real = self.busy_world()
        with mock.patch.object(sweep, "remove_worker", mock.Mock(return_value=RemoveReport("x", removed=["local sandbox"]))), \
                mock.patch.object(sweep, "link", mock.Mock()):
            dry_result = sweep_(dry, dry_run=True)
            real_result = sweep_(real)
        self.assertEqual([(a.kind, a.sbx_name, a.reason) for a in dry_result.actions],
                         [(a.kind, a.sbx_name, a.reason) for a in real_result.actions])


class FailureHandlingTests(unittest.TestCase):
    def test_a_failed_local_listing_stops_the_sweep(self):
        runner = world(extra=[(["sbx", "ls"], Result(1, "", "sbx not running"))])
        with self.assertRaises(Exception):
            sweep_(runner)

    def test_an_unavailable_cloud_is_a_warning_and_local_work_goes_on(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=9))]},
                       extra=[(["sbx", "--cloud", "ls"], Result(1, "", "not signed in"))])
        result = sweep_(runner)
        self.assertEqual([a.kind for a in result.actions], ["stop"])
        self.assertEqual(len([w for w in result.warnings if "cloud" in w]), 1)

    def test_api_keychain_and_network_errors_skip_the_step_and_never_crash(self):
        old = iso(ago(hours=100))
        errors = [TailscaleAPIError("GET", "/api", 500, "boom"),
                  RuntimeError("keychain item 'x' is missing"),
                  urllib.error.URLError("no route"),
                  OSError("network down")]
        for error in errors:
            runner = world(local=[row(A, "stopped", last_used_at=old)], envs=[env(A)])
            with mock.patch.object(manage, "backup_worker", mock.Mock(return_value=BackupReport())):
                result = sweep_(runner, api=FakeAPI(error=error))
            self.assertEqual(len(result.actions), 1, error)
            self.assertFalse(result.actions[0].done)
            self.assertTrue(result.warnings, error)
            self.assertIn(A, " ".join(result.warnings))
            self.assertEqual(len(runner.called("sbx", "rm", "--force", A)), 1)  # the rest still ran

    def test_an_exception_from_an_action_is_recorded_not_raised(self):
        runner = world(local=[row(A, "stopped", last_used_at=iso(ago(hours=100)))])
        for error in (urllib.error.URLError("no route"), OSError("disk"), RuntimeError("keychain")):
            result = self.run_with_remove_error(runner, error)
            self.assertFalse(result.actions[0].done)
            self.assertTrue(result.actions[0].error)
            self.assertTrue(result.warnings)

    def run_with_remove_error(self, runner, error):
        with mock.patch.object(sweep, "remove_worker", mock.Mock(side_effect=error)):
            return sweep_(runner)

    def test_the_sweep_never_reads_the_keychain_when_nothing_is_removed(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=1))]})
        sweep_(runner)  # FakeAPI.list_sbx_nodes raises if it were asked
        self.assertEqual(runner.called("security"), [])


class ResultTests(unittest.TestCase):
    def result(self):
        runner = world(local=[row(A), row(B, "stopped", last_used_at=iso(ago(hours=100)))],
                       threads={A: [thread(updated=ago(hours=5))]})
        remove = mock.Mock(side_effect=RemoveError("could not back up %s: no network" % B))
        with mock.patch.object(sweep, "remove_worker", remove):
            return sweep_(runner)

    def test_to_dict_has_actions_and_warnings(self):
        data = self.result().to_dict()
        self.assertEqual(sorted(data), ["actions", "warnings"])
        self.assertEqual(data["actions"][0], {
            "kind": "stop", "host": A, "sbx_name": A, "side": "local",
            "reason": "idle 5h (threshold 4h)", "done": True, "error": None})
        self.assertEqual(sorted(data["actions"][1]), ["done", "error", "host", "kind", "reason", "sbx_name", "side"])
        self.assertFalse(data["actions"][1]["done"])
        json.dumps(data)

    def test_text_has_a_line_per_action_and_the_warnings(self):
        lines = self.result().text().splitlines()
        self.assertEqual(lines[0], "stop %s: idle 5h (threshold 4h)" % A)
        self.assertTrue(lines[1].startswith("remove %s: stopped 100h (limit 72h)" % B), lines[1])
        self.assertIn("FAILED", lines[1])
        self.assertTrue(any(l.startswith("warning:") and B in l for l in lines[2:]), lines)

    def test_dry_run_text_marks_each_line(self):
        runner = world(local=[row(A)], threads={A: [thread(updated=ago(hours=5))]})
        text = sweep_(runner, dry_run=True).text()
        self.assertEqual(text, "[dry run] stop %s: idle 5h (threshold 4h)" % A)

    def test_nothing_to_do(self):
        self.assertEqual(sweep_(world()).text(), "nothing to sweep")

    def test_action_dict(self):
        a = Action("remove_template", "moved-x", "tmpl_1", "cloud", "unused")
        self.assertEqual(a.to_dict(), {"kind": "remove_template", "host": "moved-x", "sbx_name": "tmpl_1",
                                       "side": "cloud", "reason": "unused", "done": False, "error": None})


class HostAndNameDisagreeTests(unittest.TestCase):
    """A worker.json host that isn't its sandbox's name must not open a path to a removal."""

    def test_a_local_worker_whose_host_differs_from_its_name_keeps_a_same_named_cloud_sandbox(self):
        st = {"stopped": False}

        def local_ls(argv, stdin):
            return ok(json.dumps([row(A, "stopped" if st["stopped"] else "running", last_used_at=iso(ago(hours=1)))]))

        def stop(argv, stdin):
            st["stopped"] = True
            return ok("")

        runner = world(local=[row(A, "running")], cloud=[row(A, "stopped", created=ago(hours=30))],
                       metas={A: meta(A, host=B)}, threads={A: [thread(updated=ago(hours=9))]},
                       extra=[(["sbx", "ls"], local_ls), (["sbx", "stop", A], stop)])
        backup = mock.Mock(return_value=BackupReport())
        with mock.patch.object(manage, "backup_worker", backup):
            result = sweep_(runner)
        self.assertEqual(runner.called("sbx", "rm"), [])
        self.assertEqual(runner.called("sbx", "--cloud", "rm"), [])
        backup.assert_not_called()
        self.assertTrue(any("both a local worker and a cloud sandbox" in w for w in result.warnings), result.warnings)


if __name__ == "__main__":
    unittest.main()
