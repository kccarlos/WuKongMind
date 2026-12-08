# read_page masking: timing on a long page (T10)

Page: a table of 1,500 rows, 4,500 form fields and links. Run: `WukongMindTests/ReadPageMaskingTests/testReadPageTimingOnALongPage` through `scripts/remote-test.sh` (iPhone 18 Pro simulator on the Mac mini), 7 reads of structure mode on one loaded page, sorted, median shown.

Raw lines from the runs (the test prints them):

```
before (main, only type=password masked): READ_PAGE_TIMING fields=4500 read_ms median=181 min=16 max=193
after  (run 1):                           READ_PAGE_TIMING fields=4500 read_ms median=164 min=18 max=176
after  (run 2, final code):               READ_PAGE_TIMING fields=4500 read_ms median=168 min=20 max=191
```

read_page runs only on a tool call, never on load, scroll or typing. No measurable cost: the per-field check is a few attribute reads and one regex test, and code boxes are only looked at for inputs with maxlength=1.
