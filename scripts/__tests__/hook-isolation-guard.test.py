"""Guard: every destructive-gate test, and the two other gate tests whose hooks can send audit rows, imports hook_test_isolation.

A gate test that runs the real hook without the shared isolation module (see hook_test_isolation.py) can send its deny
rows, as the launcher's agent, to the live dashboard. This test is red when one of those files does not import the
module at its top level. Mutation-checked: removing the import from one file turns it red.
"""
import ast
import glob
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "hook_test_isolation"
EXTRA_GATE_TESTS = ("post-tool-injection-gate.test.py", "auth-admin-gate.test.py")
MIN_DESTRUCTIVE_GATE_TESTS = 12


def imports_isolation(path):
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=path)
    return any(isinstance(node, ast.Import) and any(a.name == MODULE for a in node.names) for node in tree.body)


def destructive_gate_tests():
    return sorted(os.path.basename(p) for p in glob.glob(os.path.join(HERE, "destructive-gate*.test.py")))


class TestGateTestsImportTheIsolation(unittest.TestCase):
    def test_the_destructive_gate_tests_are_all_found(self):
        self.assertGreaterEqual(len(destructive_gate_tests()), MIN_DESTRUCTIVE_GATE_TESTS)

    def test_every_gate_test_imports_the_isolation_module(self):
        names = destructive_gate_tests() + list(EXTRA_GATE_TESTS)
        missing = [n for n in names if not os.path.exists(os.path.join(HERE, n))
                   or not imports_isolation(os.path.join(HERE, n))]
        self.assertEqual(missing, [], "these gate tests do not import %s at their top level" % MODULE)


if __name__ == "__main__":
    unittest.main()
