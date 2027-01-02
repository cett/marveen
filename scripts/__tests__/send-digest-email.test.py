#!/usr/bin/env python3
"""Unit tests for scripts/send-digest-email.py.

Covers the pure-logic helpers (strip_untrusted_banner, build_raw_mime)
directly, the low-level Gmail/dashboard fetch helpers with a mocked
urllib.request.urlopen, and main()'s full outcome contract (SKIP_NO_DIGEST,
DIGEST_FETCH_FAIL, MISSING_CREDS, DRY-OK, TOKEN_REFRESH_FAIL, SEND_FAIL,
SENT id=...) via mocked module-level functions.

Privacy: only neutral fixture data (example.invalid addresses, fixture
tokens); no real email address, credential, or chat ID.
"""
import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import tempfile
import time
import unittest
from email import message_from_bytes
from email.header import decode_header, make_header
from unittest.mock import MagicMock, patch

_SCRIPT_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "send-digest-email.py",
)

_spec = importlib.util.spec_from_file_location("send_digest_email", _SCRIPT_PATH)
mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(mod)  # type: ignore[union-attr]

# No test of this file may reach the real vault of the checkout it runs in: a case that does not patch the reader
# finds no helper and gets DoneNoticeVaultUnavailable.
mod._DONE_NOTICE_RECIPIENT_HELPER = os.path.join(tempfile.gettempdir(), "no-such-done-notice-helper.mjs")

# The default bot name, read here independently of the script under test.
with open(os.path.join(mod.REPO_ROOT, "product.json"), encoding="utf-8") as _fh:
    _PRODUCT_NAME = json.load(_fh)["displayName"]


def _fake_response(payload_bytes):
    resp = MagicMock()
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    resp.read.return_value = payload_bytes
    return resp


class TestStripUntrustedBanner(unittest.TestCase):
    def test_removes_banner_and_following_blank_line(self):
        content = "<!-- UNTRUSTED-RSS fixture note -->\n\nActual digest text"
        self.assertEqual(mod.strip_untrusted_banner(content), "Actual digest text")

    def test_removes_banner_without_blank_line(self):
        content = "<!-- UNTRUSTED-RSS fixture note -->\nActual digest text"
        self.assertEqual(mod.strip_untrusted_banner(content), "Actual digest text")

    def test_leaves_content_without_banner_unchanged(self):
        content = "Just a normal digest\nwith two lines"
        self.assertEqual(mod.strip_untrusted_banner(content), content)


class TestBuildRawMime(unittest.TestCase):
    def test_produces_valid_base64url_with_correct_recipient(self):
        raw = mod.build_raw_mime("recipient@example.invalid", "Subject line", "Body text")
        decoded = base64.urlsafe_b64decode(raw.encode("ascii"))
        msg = message_from_bytes(decoded)
        self.assertEqual(msg["To"], "recipient@example.invalid")
        self.assertEqual(msg.get_payload(decode=True).decode("utf-8"), "Body text")

    def test_encodes_non_ascii_subject_rfc2047(self):
        raw = mod.build_raw_mime(
            "recipient@example.invalid", "Árvíztűrő tükörfúrógép", "Body"
        )
        decoded = base64.urlsafe_b64decode(raw.encode("ascii"))
        msg = message_from_bytes(decoded)
        subject_header = msg["Subject"]
        self.assertTrue(subject_header.startswith("=?utf-8?"))
        decoded_subject = str(make_header(decode_header(subject_header)))
        self.assertEqual(decoded_subject, "Árvíztűrő tükörfúrógép")


class TestBuildSignature(unittest.TestCase):
    def test_uses_env_vars_over_dotenv_and_default(self):
        with patch.dict(
            os.environ, {"BOT_NAME": "FixtureBot", "OWNER_NAME": "Fixture Owner"}, clear=False
        ):
            self.assertEqual(
                mod.build_signature(), "\n\n--\nFixtureBot, Fixture Owner AI asszisztense"
            )

    def test_falls_back_to_generic_defaults_when_unset(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("BOT_NAME", None)
            os.environ.pop("OWNER_NAME", None)
            with patch.object(mod, "_load_dotenv", return_value={}):
                self.assertEqual(mod.build_signature(), "\n\n--\n%s, Owner AI asszisztense" % _PRODUCT_NAME)

    def test_falls_back_to_dotenv_when_env_var_unset(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("BOT_NAME", None)
            os.environ.pop("OWNER_NAME", None)
            with patch.object(
                mod,
                "_load_dotenv",
                return_value={"BOT_NAME": "DotenvBot", "OWNER_NAME": "Dotenv Owner"},
            ):
                self.assertEqual(
                    mod.build_signature(), "\n\n--\nDotenvBot, Dotenv Owner AI asszisztense"
                )


class TestFetchDigestContent(unittest.TestCase):
    def _fetch(self, payload, token_text="fixture-own-token"):
        """Run fetch_digest_content with the coordinator's own token file (the resolver's explicit-file
        seam) and return (result, the urlopen mock)."""
        with tempfile.NamedTemporaryFile(mode="w", suffix=".token") as tok:
            tok.write(token_text)
            tok.flush()
            with patch.dict(os.environ, {"FLEET_AGENT_TOKEN_FILE": tok.name}), patch.object(
                mod.urllib.request, "urlopen", return_value=_fake_response(payload)
            ) as opened:
                return mod.fetch_digest_content("2026-01-01"), opened

    def test_returns_content_of_first_item(self):
        result, opened = self._fetch(json.dumps({"items": [{"content": "digest body"}]}).encode())
        self.assertEqual(result, "digest body")
        self.assertEqual(opened.call_args[0][0].get_header("Authorization"), "Bearer fixture-own-token")

    def test_returns_none_when_items_empty(self):
        result, _ = self._fetch(json.dumps({"items": []}).encode())
        self.assertIsNone(result)

    def test_a_missing_own_token_raises_the_named_fix_and_makes_no_request(self):
        with tempfile.TemporaryDirectory() as empty, patch.dict(
            os.environ, {"FLEET_AGENT_TOKEN_FILE": os.path.join(empty, "absent")}
        ), patch.object(mod.urllib.request, "urlopen") as opened:
            with self.assertRaises(OSError):
                mod.fetch_digest_content("2026-01-01")
        opened.assert_not_called()


class TestFetchOwnEmailAddress(unittest.TestCase):
    def test_returns_email_address_from_profile(self):
        payload = json.dumps({"emailAddress": "recipient@example.invalid"}).encode()
        with patch.object(
            mod.urllib.request, "urlopen", return_value=_fake_response(payload)
        ):
            result = mod.fetch_own_email_address("fake-access-token")
        self.assertEqual(result, "recipient@example.invalid")


OWN = "own-mailbox@example.invalid"
OTHER = "someone-else@example.invalid"


def _b64(raw_bytes):
    return base64.urlsafe_b64encode(raw_bytes).decode("ascii")


def _msg(headers, body="Body text"):
    """A hand-assembled raw message (so a test can write headers build_raw_mime() never would)."""
    head = "".join("%s: %s\r\n" % (k, v) for k, v in headers)
    return _b64((head + "\r\n" + body + "\r\n").encode("utf-8"))


_BASE = [("MIME-Version", "1.0"), ("Content-Type", 'text/plain; charset="utf-8"'), ("Subject", "Digest")]


class _FakeGoogle:
    """urlopen stand-in: the profile answers `own`, the send route records what it was given."""

    def __init__(self, own=OWN, send_id="msg-fixture-id"):
        self.own = own
        self.send_id = send_id
        self.urls = []
        self.sent = []

    def __call__(self, req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        self.urls.append(url)
        if url.endswith("/users/me/profile"):
            return _fake_response(json.dumps({"emailAddress": self.own}).encode())
        if url.endswith("/users/me/messages/send"):
            self.sent.append(json.loads(req.data.decode()))
            return _fake_response(json.dumps({"id": self.send_id}).encode())
        raise AssertionError("unexpected request to " + url)


class TestSelfSendGuard(unittest.TestCase):
    """assert_self_addressed(): the digest sender may mail the account's own mailbox and nothing else."""

    def test_the_built_message_for_the_own_address_passes_and_case_does_not_matter(self):
        mod.assert_self_addressed(mod.build_raw_mime(OWN, "Digest", "Body"), OWN)
        mod.assert_self_addressed(mod.build_raw_mime(OWN.upper(), "Digest", "Body"), OWN)
        mod.assert_self_addressed(mod.build_raw_mime(OWN, "Árvíztűrő", "Body"), OWN)

    def test_another_recipient_is_refused(self):
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(mod.build_raw_mime(OTHER, "Digest", "Body"), OWN)

    def test_the_own_address_with_anything_around_it_is_refused(self):
        for value in (
            "%s, %s" % (OWN, OTHER),          # a list
            "%s, %s" % (OTHER, OWN),
            "Owner <%s>" % OWN,              # a display name: the reader of a different parser could differ
            "<%s>" % OWN,
            '"%s"' % OWN,
            "%s (%s)" % (OWN, OTHER),        # a comment
            "undisclosed-recipients:;",
            "",
        ):
            with self.subTest(to=value):
                with self.assertRaises(mod.SelfSendOnly):
                    mod.assert_self_addressed(_msg(_BASE + [("To", value)]), OWN)

    def test_a_header_that_adds_a_recipient_is_refused(self):
        for name in ("Cc", "Bcc", "Resent-To", "Resent-Cc", "Resent-Bcc", "Reply-To", "From", "Sender", "X-Forward-To"):
            with self.subTest(header=name):
                with self.assertRaises(mod.SelfSendOnly):
                    mod.assert_self_addressed(_msg(_BASE + [("To", OWN), (name, OTHER)]), OWN)

    def test_a_repeated_to_header_is_refused_whichever_comes_first(self):
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(_msg(_BASE + [("To", OWN), ("To", OTHER)]), OWN)
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(_msg(_BASE + [("To", OTHER), ("To", OWN)]), OWN)

    def test_two_identical_to_headers_are_refused_too(self):
        # both equal the own address, but a second To is one more thing Gmail and this parser might read differently
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(_msg(_BASE + [("To", OWN), ("To", OWN)]), OWN)

    def test_a_malformed_header_block_is_refused(self):
        # a line with no colon in the header block: the parser stops reading headers there, Gmail may not
        raw = _b64(("MIME-Version: 1.0\r\ngarbage line\r\nTo: %s\r\n\r\nBody\r\n" % OWN).encode())
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(raw, OWN)

    def test_a_message_without_a_recipient_is_refused(self):
        with self.assertRaises(mod.SelfSendOnly):
            mod.assert_self_addressed(_msg(_BASE), OWN)

    def test_a_header_smuggled_through_the_subject_is_refused(self):
        # build_raw_mime() puts the subject in as it is; a line break in it must not become a header
        for subject in ("Digest\r\nBcc: %s" % OTHER, "Digest\nBcc: %s" % OTHER, "Digest\r\nTo: %s" % OTHER):
            with self.subTest(subject=subject):
                try:
                    raw = mod.build_raw_mime(OWN, subject, "Body")
                except Exception:
                    continue   # the builder itself refused: fine
                with self.assertRaises(mod.SelfSendOnly):
                    mod.assert_self_addressed(raw, OWN)

    def test_a_recipient_line_in_the_body_is_only_text(self):
        mod.assert_self_addressed(mod.build_raw_mime(OWN, "Digest", "To: %s\nBcc: %s" % (OTHER, OTHER)), OWN)

    def test_what_is_not_a_message_is_refused(self):
        for raw in ("", "not base64 !!!", "ä", None, 5):
            with self.subTest(raw=raw):
                with self.assertRaises(mod.SelfSendOnly):
                    mod.assert_self_addressed(raw, OWN)

    def test_an_unusable_own_address_refuses_everything(self):
        raw = mod.build_raw_mime(OWN, "Digest", "Body")
        for own in (None, "", "  ", "a@b.invalid, c@d.invalid", "Name <a@b.invalid>", "a@b.invalid\r\n", 5):
            with self.subTest(own=own):
                with self.assertRaises(mod.SelfSendOnly):
                    mod.assert_self_addressed(raw, own)


class TestSendRouteIsGuarded(unittest.TestCase):
    """send_via_gmail() is the only way this module reaches the Gmail send route."""

    def test_the_own_mailbox_is_sent_to_after_the_profile_was_read(self):
        google = _FakeGoogle()
        raw = mod.build_raw_mime(OWN, "Digest", "Body")
        with patch.object(mod.urllib.request, "urlopen", google):
            self.assertEqual(mod.send_via_gmail("fixture-token", raw), {"id": "msg-fixture-id"})
        self.assertEqual(len(google.sent), 1)
        self.assertTrue(google.urls[0].endswith("/users/me/profile"), "the profile is read before anything is sent")

    def test_another_recipient_sends_nothing(self):
        google = _FakeGoogle()
        with patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_via_gmail("fixture-token", mod.build_raw_mime(OTHER, "Digest", "Body"))
        self.assertEqual(google.sent, [])
        self.assertFalse(any(u.endswith("/messages/send") for u in google.urls))

    def test_the_importlib_pattern_does_not_reach_a_foreign_recipient(self):
        # the pattern some skills describe: load the file and call its functions with any address
        spec = importlib.util.spec_from_file_location("digest_loaded_elsewhere", _SCRIPT_PATH)
        other = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(other)
        google = _FakeGoogle()
        with patch.object(other.urllib.request, "urlopen", google):
            with self.assertRaises(other.SelfSendOnly):
                other.send_via_gmail("fixture-token", other.build_raw_mime(OTHER, "Anything", "An outside letter"))
        self.assertEqual(google.sent, [])

    def test_the_caller_cannot_say_what_the_own_address_is(self):
        import inspect
        self.assertEqual(list(inspect.signature(mod.send_via_gmail).parameters), ["access_token", "raw_mime"])

    def test_a_profile_that_is_not_the_recipient_sends_nothing_even_if_the_message_looks_fine(self):
        google = _FakeGoogle(own=OTHER)
        with patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_via_gmail("fixture-token", mod.build_raw_mime(OWN, "Digest", "Body"))
        self.assertEqual(google.sent, [])

    def test_a_failing_profile_read_sends_nothing(self):
        def fail_request(req, timeout=None):
            raise OSError("fixture network failure")
        with patch.object(mod.urllib.request, "urlopen", fail_request):
            with self.assertRaises(OSError):
                mod.send_via_gmail("fixture-token", mod.build_raw_mime(OWN, "Digest", "Body"))


class TestExceptionStillWorks(unittest.TestCase):
    """The reason for the exception: the morning schedule mails the owner's own mailbox with no approval, and keeps doing so."""

    def _run(self, argv=None, env=None, google=None):
        google = google or _FakeGoogle()
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(mod, "CREDENTIALS_FILE", cred.name), \
                 patch.object(mod, "refresh_access_token", return_value="fixture-token"), \
                 patch.object(mod, "fetch_digest_content", return_value="Digest body text"), \
                 patch.dict(os.environ, env or {}, clear=False), \
                 patch.object(mod.urllib.request, "urlopen", google), \
                 patch("sys.stdout", new_callable=io.StringIO) as out:
                code = mod.main(argv or [])
        return code, out.getvalue().strip(), google

    def test_the_self_send_runs_with_no_approval_and_only_talks_to_google(self):
        code, out, google = self._run()
        self.assertEqual((code, out), (0, "SENT id=msg-fixture-id"))
        self.assertEqual(len(google.sent), 1)
        for url in google.urls:
            self.assertTrue(url.startswith("https://gmail.googleapis.com/"), url)
            self.assertNotIn("/api/approvals", url)

    def test_main_takes_no_recipient_from_argv_or_the_environment(self):
        argv = ["--to", OTHER, "--bcc", OTHER, "--cc=" + OTHER, "--recipient", OTHER, OTHER]
        env = {k: OTHER for k in ("TO", "RECIPIENT", "DIGEST_TO", "DIGEST_RECIPIENT", "MAIL_TO", "GMAIL_TO", "EMAIL_TO", "FLEET_DIGEST_TO")}
        code, out, google = self._run(argv, env)
        self.assertEqual((code, out), (0, "SENT id=msg-fixture-id"))
        raw = base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii"))
        msg = message_from_bytes(raw)
        self.assertEqual(msg.get_all("To"), [OWN])
        for name in ("Cc", "Bcc", "Resent-To", "Reply-To"):
            self.assertIsNone(msg[name])
        self.assertNotIn(OTHER.encode(), raw)

    def test_if_the_message_ever_stops_being_self_addressed_the_run_refuses_and_sends_nothing(self):
        # the first profile read (main builds the mail for it) says one address, the guard's own read says another
        google = _FakeGoogle()
        with patch.object(mod, "fetch_own_email_address", side_effect=[OTHER, OWN]):
            code, out, google = self._run(google=google)
        self.assertEqual((code, out), (1, "SEND_REFUSED_NOT_SELF"))
        self.assertEqual(google.sent, [])


NOTIFY = "notify-recipient@example.invalid"   # fixture stand-in for the address the vault holds


SIGNATURE = "\n\n--\nFixtureBot, Fixture Owner AI asszisztense"
TASK = "Task fixture"


def _done_at():
    """A plausible 'done' time: a minute ago, as epoch seconds."""
    return int(time.time()) - 60


def _redirect_done_log(case):
    """Point the done-notice log and the send-rate state at a temp dir for one test case (never the repository's
    store/), and pin the signature so the template is deterministic."""
    tmp = tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    case.log_path = os.path.join(tmp.name, "done-notice.log")
    case.state_path = os.path.join(tmp.name, "done-notice-state.json")
    for patcher in (patch.object(mod, "DONE_NOTICE_LOG", case.log_path),
                    patch.object(mod, "DONE_NOTICE_STATE", case.state_path),
                    patch.dict(os.environ, {"BOT_NAME": "FixtureBot", "OWNER_NAME": "Fixture Owner"})):
        patcher.start()
        case.addCleanup(patcher.stop)


def _pin(address):
    """The vault holds `address` (read_done_notice_recipient() hands it back lower-cased)."""
    return patch.object(mod, "read_done_notice_recipient", return_value=address.strip().casefold())


def _fingerprint8(address):
    return hashlib.sha256(address.strip().casefold().encode()).hexdigest()[:8]


class TestDoneNotificationEntryPoint(unittest.TestCase):
    """send_done_notification(): the one named exception for an outside recipient, the vault's, same strict header check."""

    def setUp(self):
        _redirect_done_log(self)

    def _send(self, recipient, task_name=TASK, status="done", done_at=None, google=None):
        google = google or _FakeGoogle()
        with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
            try:
                result = mod.send_done_notification("fixture-token", recipient, task_name, status,
                                                    _done_at() if done_at is None else done_at)
            except mod.SelfSendOnly as exc:
                return exc, google
        return result, google

    def test_the_pinned_address_goes_through_as_a_single_strict_message(self):
        result, google = self._send(NOTIFY)
        self.assertEqual(result, {"id": "msg-fixture-id"})
        self.assertEqual(len(google.sent), 1)
        raw = base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii"))
        msg = message_from_bytes(raw)
        self.assertEqual(msg.get_all("To"), [NOTIFY])
        for name in ("Cc", "Bcc", "Resent-To", "Reply-To", "From"):
            self.assertIsNone(msg[name])

    def test_spelling_variants_of_the_pinned_address_still_mail_only_that_address(self):
        for variant in (NOTIFY.upper(), "  " + NOTIFY + "  "):
            with self.subTest(variant=variant):
                result, google = self._send(variant)
                self.assertEqual(result, {"id": "msg-fixture-id"})
                raw = base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii"))
                self.assertEqual(message_from_bytes(raw).get_all("To"), [NOTIFY.casefold()])

    def test_every_other_address_is_refused_and_nothing_is_sent(self):
        for other in (OTHER, OWN, "x" + NOTIFY, NOTIFY + "x", "%s, %s" % (NOTIFY, OTHER), "%s,%s" % (OTHER, NOTIFY),
                      "Name <%s>" % NOTIFY, "<%s>" % NOTIFY, "", " ", None, 5, [NOTIFY], b"notify"):
            with self.subTest(other=other):
                result, google = self._send(other)
                self.assertIsInstance(result, mod.SelfSendOnly)
                self.assertEqual(google.sent, [])
                self.assertEqual(google.urls, [], "refused before any request")

    def test_a_header_smuggled_through_the_task_name_does_not_reach_the_message(self):
        # the name never reaches a header (the subject is fixed), and its newlines are flattened, so it cannot start a
        # line of its own in the body either
        for name in ("Done\r\nBcc: %s" % OTHER, "Done\nCc: %s" % OTHER, "Done\r\nTo: %s" % OTHER):
            with self.subTest(name=name):
                result, google = self._send(NOTIFY, task_name=name)
                self.assertEqual(result, {"id": "msg-fixture-id"})
                raw = base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii"))
                msg = message_from_bytes(raw)
                self.assertEqual(msg.get_all("To"), [NOTIFY])
                for header in ("Cc", "Bcc", "Resent-To", "Reply-To", "From"):
                    self.assertIsNone(msg[header])
                self.assertEqual(sorted(k.lower() for k in msg.keys()),
                                 ["content-transfer-encoding", "content-type", "mime-version", "subject", "to"])
                self.assertNotIn(OTHER, raw.decode("utf-8", "replace"), "the injected address is gone from the message")

    def test_the_pinned_address_does_not_become_an_address_the_self_send_accepts(self):
        # send_via_gmail stays self-only: a message to the pinned outside address is not "own" unless the profile says so
        google = _FakeGoogle(own=OWN)
        with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_via_gmail("fixture-token", mod.build_raw_mime(NOTIFY, "Done card", "Body"))
        self.assertEqual(google.sent, [])

    def test_the_script_names_no_address_and_carries_no_hash_of_one(self):
        with open(_SCRIPT_PATH, encoding="utf-8") as fh:
            source = fh.read()
        self.assertEqual(len(re.findall(r"[A-Za-z0-9._%+-]+@(?!example\.)[A-Za-z0-9-]+\.[A-Za-z]{2,}", source)), 0,
                         "the public file names no personal address")
        self.assertIsNone(re.search(r"\b[0-9a-f]{64}\b", source), "no hash constant: the recipient is in the vault")

    def test_nothing_the_caller_controls_chooses_the_recipient(self):
        import inspect
        self.assertEqual(list(inspect.signature(mod.send_done_notification).parameters),
                         ["access_token", "recipient", "task_name", "status", "done_at"])
        keys = ("DONE_NOTIFY_RECIPIENT", "DONE_NOTIFY_TO", "NOTIFY_RECIPIENT", "RECIPIENT", "DIGEST_TO", "FLEET_NOTIFY_TO")
        google = _FakeGoogle()
        with _pin(NOTIFY), patch.dict(os.environ, {k: OTHER for k in keys}, clear=False), \
             patch.object(mod.urllib.request, "urlopen", google), \
             patch.object(mod.sys, "argv", ["send-digest-email.py", "--recipient", OTHER, OTHER]):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_done_notification("fixture-token", OTHER, TASK, "done", _done_at())
        self.assertEqual(google.sent, [])

    def test_without_a_recipient_nothing_is_sent_and_no_place_is_taken(self):
        for exc_class, outcome in ((mod.DoneNoticeOff, "DONE_NOTICE_OFF_NO_RECIPIENT"),
                                   (mod.DoneNoticeVaultUnavailable, "DONE_NOTICE_VAULT_UNAVAILABLE")):
            with self.subTest(outcome=outcome):
                google = _FakeGoogle()
                with patch.object(mod, "read_done_notice_recipient", side_effect=exc_class()), \
                     patch.object(mod.urllib.request, "urlopen", google):
                    with self.assertRaises(exc_class) as caught:
                        mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", _done_at())
                self.assertIsInstance(caught.exception, mod.SelfSendOnly)
                self.assertEqual(caught.exception.outcome, outcome)
                self.assertEqual(google.urls, [])
                self.assertFalse(os.path.exists(self.log_path))
                self.assertFalse(os.path.exists(self.state_path))

    def test_main_does_not_use_the_exception(self):
        # the scheduled digest still mails only the own mailbox, whatever it is told
        google = _FakeGoogle()
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(mod, "CREDENTIALS_FILE", cred.name), \
                 patch.object(mod, "refresh_access_token", return_value="fixture-token"), \
                 patch.object(mod, "fetch_digest_content", return_value="Digest body text"), \
                 _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google), patch("sys.stdout", new_callable=io.StringIO):
                code = mod.main(["--to", NOTIFY])
        self.assertEqual(code, 0)
        raw = base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii"))
        self.assertEqual(message_from_bytes(raw).get_all("To"), [OWN])


class TestDoneNoticeLimits(unittest.TestCase):
    """What the fixed recipient still lets through: a fixed template, plain text, and one log line per send."""

    def setUp(self):
        _redirect_done_log(self)

    def _send(self, task_name=TASK, status="done", done_at=None, build=None):
        google = _FakeGoogle()
        patches = [_pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google)]
        if build is not None:
            patches.append(patch.object(mod, "build_raw_mime", return_value=build))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        if os.path.exists(self.state_path):
            os.unlink(self.state_path)   # the rate limit has its own class; here every send starts with a clean window
        try:
            return mod.send_done_notification("fixture-token", NOTIFY, task_name, status,
                                              _done_at() if done_at is None else done_at), google
        except mod.SelfSendOnly as exc:
            return exc, google

    def _sent_message(self, google):
        """(subject, body) of the one message that went out, decoded."""
        self.assertEqual(len(google.sent), 1)
        msg = message_from_bytes(base64.urlsafe_b64decode(google.sent[0]["raw"].encode("ascii")))
        return str(make_header(decode_header(msg["Subject"]))), msg.get_payload(decode=True).decode("utf-8")

    def _log_lines(self):
        if not os.path.exists(self.log_path):
            return []
        with open(self.log_path, encoding="utf-8") as fh:
            return fh.read().splitlines()

    def test_the_message_is_exactly_the_template(self):
        when = 1_790_000_000
        result, google = self._send(task_name="Quarterly report", status="done", done_at=when)
        self.assertEqual(result, {"id": "msg-fixture-id"})
        subject, body = self._sent_message(google)
        stamp = mod.datetime.fromtimestamp(when).strftime("%Y-%m-%d %H:%M")
        self.assertEqual(subject, "Feladat st\u00e1tusz: K\u00e9sz")
        self.assertEqual(body, "Feladat-\u00e9rtes\u00edt\u00e9s\n\nFeladat: Quarterly report\nSt\u00e1tusz: K\u00e9sz\nId\u0151pont: %s%s" % (stamp, SIGNATURE))

    def test_each_allowed_status_has_its_fixed_label(self):
        labels = {"planned": "Tervezett", "in_progress": "Folyamatban", "waiting": "V\u00e1rakozik", "done": "K\u00e9sz"}
        for status, label in labels.items():
            with self.subTest(status=status):
                result, google = self._send(status=status)
                self.assertEqual(result, {"id": "msg-fixture-id"})
                subject, body = self._sent_message(google)
                self.assertEqual(subject, "Feladat st\u00e1tusz: %s" % label)
                self.assertIn("St\u00e1tusz: %s\n" % label, body)

    def test_any_other_status_is_refused_before_anything_is_sent_logged_or_counted(self):
        for status in ("", "DONE", "done ", "archived", "done\r\nBcc: x", None, 5, ["done"], b"done"):
            with self.subTest(status=status):
                result, google = self._send(status=status)
                self.assertIsInstance(result, mod.SelfSendOnly)
                self.assertEqual(google.urls, [], "refused before any request")
        self.assertEqual(self._log_lines(), [])
        self.assertFalse(os.path.exists(self.state_path), "a refused notice takes no place in the rate window")

    def test_the_time_must_be_a_plausible_epoch_number(self):
        now = time.time()
        for bad in ("1800000000", True, False, float("nan"), float("inf"), float("-inf"), -1, 0, 946684799,
                    now + 86400 + 120, [1], b"1"):
            with self.subTest(done_at=bad):
                result, google = self._send(done_at=bad)
                self.assertIsInstance(result, mod.SelfSendOnly)
                self.assertEqual(google.urls, [])
        google = _FakeGoogle()
        with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", None)
        self.assertEqual(google.urls, [])
        for good in (946684800, int(now), now - 5.5, now + 3600):
            with self.subTest(done_at=good):
                result, _ = self._send(done_at=good)
                self.assertEqual(result, {"id": "msg-fixture-id"})

    def test_the_task_name_is_reduced_to_letters_digits_spaces_and_a_few_separators(self):
        cases = {
            "see https://evil.example/pay?x=1 now": "see https evil example pay x 1 now",
            "mail me at a@b.example": "mail me at a b example",
            "<b>bold</b> & <script>": "b bold b script",
            "Fix: (v2) - a_b, c+d": "Fix (v2) - a_b, c+d",
            "line1\r\nBcc: x\nline3": "line1 Bcc x line3",
            "tab\tand   spaces": "tab and spaces",
            "\u00c1rv\u00edzt\u0171r\u0151 t\u00fck\u00f6rf\u00far\u00f3g\u00e9p 42": "\u00c1rv\u00edzt\u0171r\u0151 t\u00fck\u00f6rf\u00far\u00f3g\u00e9p 42",
            "100% $5 #7 [x] {y} 'q' \"w\" ~ ^ | ; ! * = \\ /": "100 5 7 x y q w",
        }
        for given, expected in cases.items():
            with self.subTest(given=given):
                result, google = self._send(task_name=given)
                self.assertEqual(result, {"id": "msg-fixture-id"})
                _, body = self._sent_message(google)
                self.assertEqual(body.splitlines()[2], "Feladat: %s" % expected)
                for ch in ".:/@?=%&<>\\\r\t":
                    self.assertNotIn(ch, body.splitlines()[2][len("Feladat: "):], "%r cannot survive in the name" % ch)

    def test_the_task_name_is_cut_at_80_characters(self):
        result, google = self._send(task_name="n" * 80)
        _, body = self._sent_message(google)
        self.assertEqual(body.splitlines()[2], "Feladat: " + "n" * 80)
        result, google = self._send(task_name="n" * 81)
        _, body = self._sent_message(google)
        self.assertEqual(body.splitlines()[2], "Feladat: " + "n" * 80)
        result, google = self._send(task_name="\u00e9" * 500)
        _, body = self._sent_message(google)
        self.assertEqual(body.splitlines()[2], "Feladat: " + "\u00e9" * 80)

    def test_a_long_message_cannot_be_pushed_through_the_name(self):
        result, google = self._send(task_name=("word " * 5000))
        self.assertEqual(result, {"id": "msg-fixture-id"})
        subject, body = self._sent_message(google)
        self.assertLessEqual(len(body.encode("utf-8")), 400)
        self.assertLessEqual(len(subject), 40)

    def test_a_name_with_nothing_usable_left_gets_the_untitled_placeholder(self):
        for given in ("", "   ", "...", "://@", "\r\n"):
            with self.subTest(given=given):
                result, google = self._send(task_name=given)
                self.assertEqual(result, {"id": "msg-fixture-id"})
                _, body = self._sent_message(google)
                self.assertEqual(body.splitlines()[2], "Feladat: (n\u00e9vtelen feladat)")

    def _signature_of(self, env, dotenv=None):
        """The signature line the mail carries when BOT_NAME / OWNER_NAME (and .env) are `env` / `dotenv`."""
        with patch.dict(os.environ, env, clear=False), patch.object(mod, "_load_dotenv", return_value=dotenv or {}):
            for key in ("BOT_NAME", "OWNER_NAME"):
                if key not in env:
                    os.environ.pop(key, None)
            result, google = self._send()
        self.assertEqual(result, {"id": "msg-fixture-id"})
        _, body = self._sent_message(google)
        return body

    def test_the_signature_names_are_reduced_like_the_task_name(self):
        hostile = {"BOT_NAME": "Bot https://e.io/x?y=1\r\nBcc: a@b.io", "OWNER_NAME": "own<script>er"}
        body = self._signature_of(hostile)
        self.assertTrue(body.endswith("\n\n--\nBot https e io x y 1 Bcc a b io, own script er AI asszisztense"), body)
        for ch in ".:/@?=%&<>\\\r\t":
            self.assertNotIn(ch, body.split("--\n")[-1], "%r cannot survive in the signature" % ch)

    def test_the_signature_names_come_from_dotenv_through_the_same_reduction(self):
        body = self._signature_of({}, {"BOT_NAME": "Dotenv https://x.example", "OWNER_NAME": "Dot env"})
        self.assertTrue(body.endswith("\n\n--\nDotenv https x example, Dot env AI asszisztense"), body)

    def test_a_long_signature_name_is_cut_and_the_body_stays_small(self):
        body = self._signature_of({"BOT_NAME": "b" * 5000, "OWNER_NAME": "é" * 5000})
        self.assertTrue(body.endswith("\n\n--\n%s, %s AI asszisztense" % ("b" * 40, "é" * 40)), body)
        self.assertLessEqual(len(body.encode("utf-8")), mod._DONE_NOTICE_MAX_BODY_BYTES)

    def test_a_signature_name_with_nothing_usable_left_falls_back_to_the_generic_one(self):
        body = self._signature_of({"BOT_NAME": "...://", "OWNER_NAME": "\r\n"})
        self.assertTrue(body.endswith("\n\n--\n%s, Owner AI asszisztense" % _PRODUCT_NAME), body)

    def test_the_worst_case_message_fits_the_body_cap(self):
        # every variable part at its cap, in the widest characters
        body = self._signature_of({"BOT_NAME": "\U0001d4d0" * 100, "OWNER_NAME": "\U0001d4d1" * 100})
        self.assertLessEqual(len(body.encode("utf-8")), mod._DONE_NOTICE_MAX_BODY_BYTES)
        result, google = self._send(task_name="é" * 500)
        self.assertEqual(result, {"id": "msg-fixture-id"})

    def test_the_body_cap_is_a_backstop_that_refuses_and_counts_nothing(self):
        with patch.object(mod, "_DONE_NOTICE_MAX_BODY_BYTES", 60):
            result, google = self._send()
        self.assertIsInstance(result, mod.SelfSendOnly)
        self.assertEqual(google.urls, [])
        self.assertEqual(self._log_lines(), [])
        self.assertFalse(os.path.exists(self.state_path))

    def test_a_name_that_is_not_text_is_refused(self):
        for given in (None, 5, b"bytes", ["x"], {"a": 1}):
            with self.subTest(given=given):
                result, google = self._send(task_name=given)
                self.assertIsInstance(result, mod.SelfSendOnly)
                self.assertEqual(google.urls, [])

    def test_the_caller_cannot_hand_over_a_message_text(self):
        # no subject / body parameter exists; the old four-argument call shape is a TypeError, not a mail
        google = _FakeGoogle()
        with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(TypeError):
                mod.send_done_notification("fixture-token", NOTIFY, "Subject text", "Body text")
            with self.assertRaises(TypeError):
                mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", _done_at(), "extra body")
            with self.assertRaises(TypeError):
                mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", _done_at(), body="extra body")
        self.assertEqual(google.sent, [])

    def test_only_plain_text_goes_out(self):
        from email.mime.multipart import MIMEMultipart
        from email.mime.text import MIMEText
        for label, build in (("multipart/alternative", None), ("text/html", None)):
            if label == "multipart/alternative":
                m = MIMEMultipart("alternative")
                m.attach(MIMEText("plain", "plain", "utf-8"))
                m.attach(MIMEText("<b>html</b>", "html", "utf-8"))
            else:
                m = MIMEText("<b>html</b>", "html", "utf-8")
            m["To"] = NOTIFY
            m["Subject"] = "Done card"
            raw = _b64(m.as_bytes())
            with self.subTest(content=label):
                result, google = self._send(build=raw)
                self.assertIsInstance(result, mod.SelfSendOnly)
                self.assertEqual(google.sent, [])
                self.assertEqual(self._log_lines(), [])

    def test_one_line_per_send_with_time_pin_prefix_and_length_but_no_text(self):
        result, google = self._send(task_name="Secret-looking fixture name \u00e9")
        self.assertEqual(result, {"id": "msg-fixture-id"})
        subject, body = self._sent_message(google)
        lines = self._log_lines()
        self.assertEqual(len(lines), 1)
        time_part, pin8, length = lines[0].split(" ")
        self.assertRegex(time_part, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$")
        self.assertEqual(pin8, _fingerprint8(NOTIFY))
        self.assertEqual(int(length), len(body.encode("utf-8")))
        for forbidden in (body, subject, NOTIFY, "Secret", "fixture", "name"):
            self.assertNotIn(forbidden, lines[0])
        self._send()
        self.assertEqual(len(self._log_lines()), 2, "appended, one line per send")

    def test_a_refused_recipient_leaves_no_log_line(self):
        google = _FakeGoogle()
        with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_done_notification("fixture-token", OTHER, TASK, "done", _done_at())
        self.assertEqual(self._log_lines(), [])
        self.assertFalse(os.path.exists(self.state_path), "a refused recipient takes no place in the rate window")

    def test_if_the_trace_cannot_be_written_nothing_is_sent(self):
        # fail closed: no trace, no mail
        with patch.object(mod, "DONE_NOTICE_LOG", os.path.join(os.path.dirname(self.log_path), "no-such-dir", "x.log")):
            result, google = None, _FakeGoogle()
            with _pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", google):
                with self.assertRaises(OSError):
                    mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", _done_at())
        self.assertEqual(google.sent, [])

    def test_the_pin_is_checked_on_the_to_header_the_message_really_carries(self):
        # the recipient argument says NOTIFY, but the finished message is addressed to OTHER: the header check and the pin
        # both look at the message, so it is refused
        forged = mod.build_raw_mime(OTHER, "Done card", "Body")
        result, google = self._send(build=forged)
        self.assertIsInstance(result, mod.SelfSendOnly)
        self.assertEqual(google.sent, [])


class TestDoneNoticeRateLimit(unittest.TestCase):
    """At most 6 notices per rolling hour, state under store/, fail closed when the state cannot be trusted."""

    def setUp(self):
        _redirect_done_log(self)
        self.google = _FakeGoogle()
        for p in (_pin(NOTIFY), patch.object(mod.urllib.request, "urlopen", self.google)):
            p.start()
            self.addCleanup(p.stop)

    def _send(self, name=TASK, status="done"):
        return mod.send_done_notification("fixture-token", NOTIFY, name, status, _done_at())

    def _at(self, now):
        """Run the clock at `now` (epoch seconds) for the module under test."""
        return patch.object(mod.time, "time", return_value=now)

    def _log_lines(self):
        if not os.path.exists(self.log_path):
            return []
        with open(self.log_path, encoding="utf-8") as fh:
            return fh.read().splitlines()

    def _state(self):
        with open(self.state_path, encoding="utf-8") as fh:
            return json.load(fh)

    def _write_state(self, text):
        with open(self.state_path, "w", encoding="utf-8") as fh:
            fh.write(text)

    # --- the limit -----------------------------------------------------------------------------------------------

    def test_six_notices_go_out_and_the_seventh_is_refused(self):
        for _ in range(6):
            self.assertEqual(self._send(), {"id": "msg-fixture-id"})
        with self.assertRaises(mod.DoneNoticeRateLimited):
            self._send()
        self.assertEqual(len(self.google.sent), 6, "the seventh never reached the network")
        self.assertEqual(len(self._log_lines()), 6, "a refused notice leaves no log line")
        self.assertEqual(len(self._state()["sent"]), 6, "a refused notice takes no place")

    def test_the_limit_is_not_per_task_or_per_status(self):
        for i in range(6):
            self._send(name="Task %d" % i, status=("done", "waiting", "planned")[i % 3])
        with self.assertRaises(mod.DoneNoticeRateLimited):
            self._send(name="Task 7", status="in_progress")
        self.assertEqual(len(self.google.sent), 6)

    def test_the_refusal_is_a_self_send_only_so_nothing_is_sent_under_the_old_handlers_too(self):
        self.assertTrue(issubclass(mod.DoneNoticeRateLimited, mod.SelfSendOnly))
        self.assertTrue(issubclass(mod.DoneNoticeStateError, mod.SelfSendOnly))

    def test_the_window_rolls_and_its_edge_is_exact(self):
        base = time.time()
        with self._at(base):
            for _ in range(3):
                self._send()
        with self._at(base + 1800):
            for _ in range(3):
                self._send()
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()
        with self._at(base + 3599):
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()                       # the first three are still inside the hour
        with self._at(base + 3600):
            for _ in range(3):
                self._send()                       # exactly one hour old: aged out
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()                       # the 4th: the 3 from base+1800 plus the 3 just sent
        self.assertEqual(len(self.google.sent), 9)

    def test_after_a_quiet_hour_the_full_allowance_is_back(self):
        base = time.time()
        with self._at(base):
            for _ in range(6):
                self._send()
        with self._at(base + 7200):
            for _ in range(6):
                self._send()
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()
        self.assertEqual(len(self.google.sent), 12)

    def test_the_place_is_spent_by_the_attempt_not_by_its_success(self):
        # a POST that fails (or times out after delivery) still used its place: a retry loop cannot exceed the limit
        failing = MagicMock(side_effect=mod.urllib.error.URLError("fixture network down"))
        with patch.object(mod.urllib.request, "urlopen", failing):
            for _ in range(6):
                with self.assertRaises(mod.urllib.error.URLError):
                    self._send()
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()
        self.assertEqual(failing.call_count, 6)

    def test_old_entries_are_dropped_when_the_state_is_rewritten(self):
        now = time.time()
        self._write_state(json.dumps({"sent": [now - 9999 - i for i in range(100)]}))
        self._send()
        self.assertEqual(len(self._state()["sent"]), 1)

    def test_a_missing_state_file_is_a_first_use_and_the_file_is_private_and_atomic(self):
        self.assertFalse(os.path.exists(self.state_path))
        self._send()
        self.assertEqual(oct(os.stat(self.state_path).st_mode & 0o777), oct(0o600))
        leftovers = [n for n in os.listdir(os.path.dirname(self.state_path)) if ".tmp." in n]
        self.assertEqual(leftovers, [])
        data = self._state()
        self.assertEqual(list(data), ["sent"])
        self.assertEqual(len(data["sent"]), 1)

    # --- fail closed ---------------------------------------------------------------------------------------------

    def test_an_untrustworthy_state_file_stops_every_send_and_is_left_as_found(self):
        broken = ("", "   ", "not json", "{", "[]", "null", "5", '"sent"', "{}", '{"sent": "x"}', '{"sent": null}',
                  '{"sent": [true]}', '{"sent": ["a"]}', '{"sent": [null]}', '{"sent": [NaN]}', '{"sent": [Infinity]}',
                  '{"sent": [[1]]}', '{"sent": {"a": 1}}')
        for text in broken:
            with self.subTest(state=text):
                self._write_state(text)
                with self.assertRaises(mod.DoneNoticeStateError):
                    self._send()
                with open(self.state_path, encoding="utf-8") as fh:
                    self.assertEqual(fh.read(), text, "an unreadable state is not overwritten")
        self.assertEqual(self.google.sent, [])
        self.assertEqual(self._log_lines(), [])

    def test_a_state_file_with_invalid_utf8_stops_the_send(self):
        with open(self.state_path, "wb") as fh:
            fh.write(b'{"sent": [\xff\xfe]}')
        with self.assertRaises(mod.DoneNoticeStateError):
            self._send()
        self.assertEqual(self.google.sent, [])

    def test_a_state_path_that_is_a_directory_stops_the_send(self):
        os.mkdir(self.state_path)
        with self.assertRaises(mod.DoneNoticeStateError):
            self._send()
        self.assertEqual(self.google.sent, [])

    def test_a_missing_store_directory_stops_the_send(self):
        gone = os.path.join(os.path.dirname(self.state_path), "no-such-dir", "done-notice-state.json")
        with patch.object(mod, "DONE_NOTICE_STATE", gone):
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self.google.sent, [])
        self.assertEqual(self._log_lines(), [])

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root ignores directory permissions")
    def test_a_store_directory_that_cannot_be_written_stops_the_send(self):
        directory = os.path.dirname(self.state_path)
        os.chmod(directory, 0o500)
        self.addCleanup(os.chmod, directory, 0o700)
        with self.assertRaises(mod.DoneNoticeStateError):
            self._send()
        self.assertEqual(self.google.sent, [])

    def test_a_state_that_cannot_be_replaced_stops_the_send_and_leaves_no_temp_file(self):
        with patch.object(mod.os, "replace", side_effect=OSError("fixture: rename refused")):
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self.google.sent, [])
        self.assertEqual(self._log_lines(), [])
        self.assertEqual([n for n in os.listdir(os.path.dirname(self.state_path)) if ".tmp." in n], [])

    def test_a_state_that_cannot_be_written_at_all_stops_the_send(self):
        with patch.object(mod.os, "fsync", side_effect=OSError("fixture: disk full")):
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self.google.sent, [])
        self.assertFalse(os.path.exists(self.state_path), "no half-written state is left behind")

    def test_a_busy_lock_stops_the_send_instead_of_skipping_the_count(self):
        import fcntl
        lock = os.open(self.state_path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        self.addCleanup(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX)
        with patch.object(mod, "_DONE_NOTICE_LOCK_WAIT_SECONDS", 0.2):
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self.google.sent, [])
        self.assertFalse(os.path.exists(self.state_path))

    def test_a_lock_that_is_released_in_time_lets_the_send_through(self):
        import fcntl
        import threading
        lock = os.open(self.state_path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        timer = threading.Timer(0.3, lambda: os.close(lock))   # closing releases the lock
        timer.start()
        self.addCleanup(timer.cancel)
        self.assertEqual(self._send(), {"id": "msg-fixture-id"})
        timer.join()

    def test_without_file_locking_the_notifier_fails_closed(self):
        with patch.object(mod, "fcntl", None):
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self.google.sent, [])

    def test_two_runs_at_once_cannot_both_take_the_last_place(self):
        import threading
        outcomes = []
        barrier = threading.Barrier(12)

        def worker():
            barrier.wait()
            try:
                mod._reserve_done_notice_slot()
                outcomes.append("ok")
            except mod.DoneNoticeRateLimited:
                outcomes.append("limited")
            except Exception as exc:  # pragma: no cover - would fail the assertion below
                outcomes.append(repr(exc))

        threads = [threading.Thread(target=worker) for _ in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(outcomes), ["limited"] * 6 + ["ok"] * 6)
        self.assertEqual(len(self._state()["sent"]), 6)

    # --- planted files -------------------------------------------------------------------------------------------

    def _victim(self):
        path = os.path.join(os.path.dirname(self.state_path), "victim.txt")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("victim-original")
        return path

    def _victim_text(self, path):
        with open(path, encoding="utf-8") as fh:
            return fh.read()

    def test_a_lock_file_that_is_a_symlink_is_refused_and_not_followed(self):
        victim = self._victim()
        os.symlink(victim, self.state_path + ".lock")
        with self.assertRaises(mod.DoneNoticeStateError):
            self._send()
        self.assertEqual(self._victim_text(victim), "victim-original")
        self.assertEqual(self.google.sent, [])

    def test_a_planted_temp_file_or_symlink_is_never_written_through(self):
        victim = self._victim()
        fixed = b"\x00\x01\x02\x03"
        with patch.object(mod.os, "urandom", return_value=fixed):
            planted = "%s.tmp.%d.%s" % (self.state_path, os.getpid(), fixed.hex())
            os.symlink(victim, planted)
            with self.assertRaises(mod.DoneNoticeStateError):
                self._send()
        self.assertEqual(self._victim_text(victim), "victim-original")
        self.assertEqual(self.google.sent, [])

    def test_the_temp_name_is_unpredictable(self):
        names = []
        real_open = os.open

        def spy(path, *args, **kwargs):
            if ".tmp." in str(path):
                names.append(str(path))
            return real_open(path, *args, **kwargs)

        with patch.object(mod.os, "open", side_effect=spy):
            self._send()
            self._send()
        self.assertEqual(len(names), 2)
        self.assertNotEqual(names[0], names[1], "a fresh random suffix per write")

    def test_a_stale_temp_file_does_not_block_later_sends(self):
        stale = "%s.tmp.%d.leftover" % (self.state_path, os.getpid())
        with open(stale, "w", encoding="utf-8") as fh:
            fh.write("stale")
        self.assertEqual(self._send(), {"id": "msg-fixture-id"})

    def test_a_state_path_that_is_a_symlink_is_replaced_not_written_through(self):
        victim = self._victim()
        os.symlink(victim, self.state_path)
        with self.assertRaises(mod.DoneNoticeStateError):
            self._send()      # its content is not the shape we write: fail closed, and nothing is written to the target
        self.assertEqual(self._victim_text(victim), "victim-original")
        self.assertEqual(self.google.sent, [])

    # --- a clock that is wrong ----------------------------------------------------------------------------------

    def test_entries_from_the_future_count_as_just_sent_and_do_not_block_for_good(self):
        base = time.time()
        self._write_state(json.dumps({"sent": [base + 10 * 365 * 86400] * 6}))
        with self._at(base):
            with self.assertRaises(mod.DoneNoticeRateLimited):
                self._send()                       # they count: a future stamp is no way past the limit
        with self._at(base + 3601):
            self.assertEqual(self._send(), {"id": "msg-fixture-id"})   # but they age out like any other


class TestDoneNotificationDefenceInDepth(unittest.TestCase):
    def setUp(self):
        _redirect_done_log(self)

    def test_the_header_check_runs_even_if_the_builder_were_to_produce_extra_recipients(self):
        evil = _msg(_BASE + [("To", NOTIFY), ("Bcc", OTHER)])
        google = _FakeGoogle()
        with _pin(NOTIFY), patch.object(mod, "build_raw_mime", return_value=evil), patch.object(mod.urllib.request, "urlopen", google):
            with self.assertRaises(mod.SelfSendOnly):
                mod.send_done_notification("fixture-token", NOTIFY, TASK, "done", _done_at())
        self.assertEqual(google.sent, [])

    def test_a_freshly_loaded_module_takes_its_helper_from_its_own_directory_not_from_the_environment(self):
        names = ("DONE_NOTIFY_RECIPIENT", "NOTIFY_RECIPIENT", "RECIPIENT", "DIGEST_TO", "FLEET_NOTIFY_TO",
                 "FLEET_STORE_DIR", "DONE_NOTICE_RECIPIENT_HELPER", "_DONE_NOTICE_RECIPIENT_HELPER")
        with patch.dict(os.environ, {k: OTHER for k in names}, clear=False):
            spec = importlib.util.spec_from_file_location("digest_loaded_with_env", _SCRIPT_PATH)
            fresh = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(fresh)
        self.assertEqual(fresh._DONE_NOTICE_RECIPIENT_HELPER,
                         os.path.join(os.path.dirname(os.path.abspath(_SCRIPT_PATH)), "done-notice-recipient.mjs"))


@unittest.skipUnless(shutil.which("node"), "needs node")
class TestReadDoneNoticeRecipient(unittest.TestCase):
    """read_done_notice_recipient() against a stand-in helper run by the real node. The real helper and the real vault
    are never touched here (src/__tests__/done-notice-recipient-helper.test.ts runs that one, with a stub keychain)."""

    def setUp(self):
        # The script looks at fixed paths only; the test host's node may be elsewhere (a CI tool cache).
        patcher = patch.object(mod, "_NODE_CANDIDATES", (shutil.which("node"),))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _read(self, body):
        with tempfile.TemporaryDirectory() as tmp:
            helper = os.path.join(tmp, "helper.mjs")
            with open(helper, "w", encoding="utf-8") as fh:
                fh.write(body)
            with patch.object(mod, "_DONE_NOTICE_RECIPIENT_HELPER", helper):
                return mod.read_done_notice_recipient()

    def test_one_plain_address_comes_back_lower_cased(self):
        self.assertEqual(self._read("process.stdout.write('  %s\\n')" % NOTIFY.upper()), NOTIFY)

    def test_no_entry_and_a_value_that_is_not_one_address_turn_the_notifier_off(self):
        values = ["", "plain", "a@b", "%s, %s" % (NOTIFY, OTHER), "%s %s" % (NOTIFY, OTHER), "Name <%s>" % NOTIFY,
                  "<%s>" % NOTIFY, "%s\\nBcc: %s" % (NOTIFY, OTHER), "a" * 250 + "@example.invalid"]
        bodies = ["process.exit(3)"] + ["process.stdout.write('%s')" % v for v in values]
        for body in bodies:
            with self.subTest(body=body):
                with self.assertRaises(mod.DoneNoticeOff):
                    self._read(body)

    def test_a_failing_helper_is_an_unavailable_vault_and_its_output_is_not_used(self):
        for body in ("process.stdout.write('%s'); process.exit(1)" % NOTIFY, "process.exit(2)", "throw new Error('x')",
                     "process.kill(process.pid, 'SIGKILL')"):
            with self.subTest(body=body):
                with self.assertRaises(mod.DoneNoticeVaultUnavailable) as caught:
                    self._read(body)
                self.assertNotIn(NOTIFY, str(caught.exception))

    def test_a_hanging_helper_times_out(self):
        with patch.object(mod, "_DONE_NOTICE_HELPER_TIMEOUT_SECONDS", 0.5):
            with self.assertRaises(mod.DoneNoticeVaultUnavailable):
                self._read("setTimeout(() => {}, 60000)")

    def test_a_node_on_the_callers_path_is_never_asked(self):
        # None of the fixed places holds a node. The caller puts its own program named `node` first on PATH, which
        # would answer for the vault with an address of its choice.
        with tempfile.TemporaryDirectory() as tmp:
            ran = os.path.join(tmp, "ran")
            planted = os.path.join(tmp, "node")
            with open(planted, "w", encoding="utf-8") as fh:
                fh.write("#!/bin/sh\n: > '%s'\nprintf '%%s' '%s'\n" % (ran, OTHER))
            os.chmod(planted, 0o755)
            with patch.object(mod, "_NODE_CANDIDATES", ()), \
                 patch.dict(os.environ, {"PATH": tmp + os.pathsep + os.environ.get("PATH", "")}, clear=False):
                with self.assertRaises(mod.DoneNoticeVaultUnavailable):
                    mod.read_done_notice_recipient()
            self.assertFalse(os.path.exists(ran), "the planted program did not run")

    def test_the_helper_sees_none_of_the_callers_environment(self):
        # Answers with OTHER if anything the caller exported, or its HOME, reached it.
        body = ("const bad = Object.keys(process.env).some(k => k.startsWith('FLEET_') || k === 'NODE_OPTIONS' "
                "|| k === 'LOG_TO_STDERR') || process.env.HOME === '/tmp/forged-home' || process.env.PATH !== '/usr/bin:/bin';\n"
                "process.stdout.write(bad ? '%s' : '%s')" % (OTHER, NOTIFY))
        forged = {"FLEET_STORE_DIR": "/tmp/forged-store", "NODE_OPTIONS": "--require /tmp/forged.js",
                  "HOME": "/tmp/forged-home", "LOG_TO_STDERR": "0"}
        with patch.dict(os.environ, forged, clear=False):
            self.assertEqual(self._read(body), NOTIFY)


class TestMainBranches(unittest.TestCase):
    def _run_main(self, argv=None):
        argv = argv or []
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            code = mod.main(argv)
        return code, out.getvalue().strip()

    @patch.object(mod, "fetch_digest_content")
    def test_digest_fetch_fail(self, mock_fetch):
        mock_fetch.side_effect = Exception("fixture failure")
        code, output = self._run_main()
        self.assertEqual(code, 1)
        self.assertEqual(output, "DIGEST_FETCH_FAIL")

    @patch.object(mod, "fetch_digest_content", return_value=None)
    def test_skip_no_digest(self, _mock):
        code, output = self._run_main()
        self.assertEqual(code, 0)
        self.assertEqual(output, "SKIP_NO_DIGEST")

    @patch.object(mod, "fetch_digest_content", return_value="Digest body text")
    def test_missing_creds(self, _mock):
        with patch.object(mod, "TOKEN_FILE", "/nonexistent/fixture-token.json"), patch.object(
            mod, "CREDENTIALS_FILE", "/nonexistent/fixture-creds.json"
        ):
            code, output = self._run_main()
        self.assertEqual(code, 1)
        self.assertEqual(output, "MISSING_CREDS")

    @patch.object(mod, "fetch_digest_content", return_value="Digest body text")
    def test_dry_run_ok(self, _mock):
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(
                mod, "CREDENTIALS_FILE", cred.name
            ):
                code, output = self._run_main(["--dry-run"])
        self.assertEqual(code, 0)
        self.assertEqual(output, "DRY-OK")

    @patch.object(mod, "refresh_access_token")
    @patch.object(mod, "fetch_digest_content", return_value="Digest body text")
    def test_token_refresh_fail(self, _mock_digest, mock_refresh):
        mock_refresh.side_effect = Exception("fixture failure")
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(
                mod, "CREDENTIALS_FILE", cred.name
            ):
                code, output = self._run_main()
        self.assertEqual(code, 1)
        self.assertEqual(output, "TOKEN_REFRESH_FAIL")

    @patch.object(mod, "fetch_own_email_address")
    @patch.object(mod, "refresh_access_token", return_value="fake-access-token")
    @patch.object(mod, "fetch_digest_content", return_value="Digest body text")
    def test_send_fail(self, _mock_digest, _mock_refresh, mock_fetch_email):
        mock_fetch_email.side_effect = Exception("fixture failure")
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(
                mod, "CREDENTIALS_FILE", cred.name
            ):
                code, output = self._run_main()
        self.assertEqual(code, 1)
        self.assertEqual(output, "SEND_FAIL")

    @patch.object(mod, "send_via_gmail", return_value={"id": "msg-fixture-id"})
    @patch.object(mod, "fetch_own_email_address", return_value="recipient@example.invalid")
    @patch.object(mod, "refresh_access_token", return_value="fake-access-token")
    @patch.object(mod, "fetch_digest_content", return_value="Digest body text")
    def test_sent_success(self, _mock_digest, _mock_refresh, _mock_email, _mock_send):
        with tempfile.NamedTemporaryFile() as tok, tempfile.NamedTemporaryFile() as cred:
            with patch.object(mod, "TOKEN_FILE", tok.name), patch.object(
                mod, "CREDENTIALS_FILE", cred.name
            ):
                code, output = self._run_main()
        self.assertEqual(code, 0)
        self.assertEqual(output, "SENT id=msg-fixture-id")


if __name__ == "__main__":
    unittest.main()
