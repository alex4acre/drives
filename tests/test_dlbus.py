# SPDX-License-Identifier: MIT

"""Unknown Data Layer result codes become a BusError for that one call (no Data Layer library needed)."""

import unittest

from app.dlbus import _known_results, unknown_result
from app.framework.bus import BusError


class UnknownResultTest(unittest.TestCase):

    def test_message_from_device(self):
        # the text the X3 showed for a power supply parameter of the XCS2 (2026-11-07); TypeError on Python 3.12
        e = unknown_result(TypeError("error in Result._missing_: returned -1878847487 instead of None or a valid member"))
        self.assertIsInstance(e, BusError)
        self.assertEqual(e.code, "DL_RESULT_0x90031001")

    def test_enum_message(self):
        self.assertEqual(unknown_result(ValueError("2416119809 is not a valid Result")).code, "DL_RESULT_0x90031001")

    def test_other_value_errors_stay(self):
        self.assertIsNone(unknown_result(ValueError("invalid literal for int()")))

    def test_wrapper(self):
        class B:
            def __init__(self, exc):
                self.exc = exc

            @_known_results
            def read(self, address):
                raise self.exc
        for exc in (ValueError("2416119809 is not a valid Result"),
                    TypeError("error in Result._missing_: returned -1878847487 instead of None or a valid member")):
            with self.assertRaises(BusError):
                B(exc).read("x")
        with self.assertRaises(TypeError):                 # other TypeErrors stay what they are
            B(TypeError("unsupported operand")).read("x")

    def test_real_enum_error(self):
        # the exception this Python's Enum really raises for an unknown member, whatever its type
        import enum

        class Result(enum.IntEnum):
            OK = 0

            @classmethod
            def _missing_(cls, value):
                return value                     # what ctrlxdatalayer's Result does: not a member
        try:
            Result(-1878847487)
        except (ValueError, TypeError) as e:
            self.assertEqual(unknown_result(e).code, "DL_RESULT_0x90031001")


if __name__ == "__main__":
    unittest.main()
