# Office import fixtures

These Office files contain only task-generated test text and numbers. No customer files are included.

`seed.*` cover the legacy and OOXML formats of Sheet and Doc, and PPTX for Slide. `nested-ole.pptx` contains an embedded Office attachment, which a Unit import stores as a `UnitEmbedded` file and a Unit export loads back. `stale-formulas.xlsx` is a minimal workbook authored in Microsoft Excel (`A1=10`, `B1==A1*3`, `C1==A1+B1`, `D1:D2==SEQUENCE(2)`) with its cached `<v>` elements in `sheet1.xml` manually edited (`B1=999`, `C1` omitted, `D1=777`, `D2=888`) and document author properties cleared, used to verify that Sheet XLSX import recalculates stale and uncached formulas.
