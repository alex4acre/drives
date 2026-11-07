# SPDX-License-Identifier: MIT

"""Unknown Data Layer result codes become a BusError for that one call (no Data Layer library needed)."""

import unittest

from app.dlbus import _known_results, unknown_result
from app.framework.bus import BusError


class UnknownResultTest(unittest.TestCase):

    def test_message_from_device(self):
        # the text the X3 showed for a power supply parameter of the XCS2 (2026-11-07)
        e = unknown_result(ValueError("error in Result._missing_: returned -1878847487 instead of None or a valid member"))
        self.assertIsInstance(e, BusError)
        self.assertEqual(e.code, "DL_RESULT_0x90031001")

    def test_enum_message(self):
        self.assertEqual(unknown_result(ValueError("2416119809 is not a valid Result")).code, "DL_RESULT_0x90031001")

    def test_other_value_errors_stay(self):
        self.assertIsNone(unknown_result(ValueError("invalid literal for int()")))

    def test_wrapper(self):
        class B:
            @_known_results
            def read(self, address):
                raise ValueError("-1878847487 is not a valid Result")
        with self.assertRaises(BusError):
            B().read("x")


if __name__ == "__main__":
    unittest.main()
