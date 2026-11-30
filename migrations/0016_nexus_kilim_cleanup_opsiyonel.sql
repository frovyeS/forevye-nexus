-- OPSİYONEL: Yama 3'ün ilk (50 kartlık) 0014 sürümünü Nexus veritabanına ZATEN uyguladıysan çalıştır.
-- Seccade / mihrab / "Gelin Kız" kartlarını (11 adet) mağazadan kaldırır. Satılmış (stock_sold > 0) kartlara DOKUNMAZ.
-- 0014'ü hiç uygulamadıysan bu dosyaya gerek yok.
DELETE FROM shop_products
WHERE id IN ('nx280_396','nx280_397','nx280_398','nx280_401','nx280_405','nx280_406','nx280_407','nx280_408','nx280_409','nx280_410','nx280_417')
  AND stock_sold = 0;
