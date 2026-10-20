-- Mirrors the shape of production tenant + inventory data found by the read-only
-- audit of 2026-10-21 (counts and states only — no production values copied):
--   4 tenants, each with exactly one active location; settings.currency only on spice-of-india
--   inventory only in royal-tandoor: 4 items (all soft-deleted, unit 'kg'), 2 vendors (soft-deleted)
--   34 movements: 13 purchase, 11 wastage (6 costed), 1 correction (costed), 9 adjustment
--   13 lots (3 uncosted; fully / partially / un-consumed); 2 pre-costing positive adjustments without a lot
INSERT INTO tenant.restaurants (id, slug, name, plan, has_inventory, settings) VALUES
  ('11111111-0000-0000-0000-000000000001', 'royal-tandoor',   'Royal Tandoor',   'pro',     FALSE, '{"gst":{"enabled":true,"cgst_rate":2.5,"sgst_rate":2.5}}'),
  ('11111111-0000-0000-0000-000000000002', 'cafe-bodhi-tree', 'Cafe Bodhi Tree', 'starter', FALSE, '{}'),
  ('11111111-0000-0000-0000-000000000003', 'spice-of-india',  'Spice of India',  'growth',  FALSE, '{"currency":"INR","timezone":"Asia/Kolkata"}'),
  ('11111111-0000-0000-0000-000000000004', 'avartana',        'Avartana',        'starter', FALSE, '{}');
INSERT INTO tenant.locations (id, tenant_id, name) VALUES
  ('22222222-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', 'RT main'),
  ('22222222-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000002', 'CBT main'),
  ('22222222-0000-0000-0000-000000000003', '11111111-0000-0000-0000-000000000003', 'SOI main'),
  ('22222222-0000-0000-0000-000000000004', '11111111-0000-0000-0000-000000000004', 'AV main');

INSERT INTO inventory.items (id, tenant_id, name, unit, deleted_at) VALUES
  ('33333333-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', 'Paneer',  'kg', '2026-09-14 10:00+00'),
  ('33333333-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001', 'Chicken', 'kg', '2026-09-14 10:00+00'),
  ('33333333-0000-0000-0000-000000000003', '11111111-0000-0000-0000-000000000001', 'Onion',   'kg', '2026-09-14 10:00+00'),
  ('33333333-0000-0000-0000-000000000004', '11111111-0000-0000-0000-000000000001', 'Butter',  'kg', '2026-09-14 10:00+00');
INSERT INTO inventory.vendors (id, tenant_id, name, deleted_at) VALUES
  ('44444444-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000001', 'Dairy Co', '2026-09-14 10:00+00'),
  ('44444444-0000-0000-0000-000000000002', '11111111-0000-0000-0000-000000000001', 'Meat Co',  '2026-09-14 10:00+00');

INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity, reference_type, created_at) VALUES
  ('11111111-0000-0000-0000-000000000001', '33333333-0000-0000-0000-000000000003', 'adjustment', 5, 'manual', '2026-09-13 18:01:00+00'),
  ('11111111-0000-0000-0000-000000000001', '33333333-0000-0000-0000-000000000004', 'adjustment', 2, 'manual', '2026-09-13 18:02:00+00');

DO $$
DECLARE i INT; mid UUID; item UUID; cost BIGINT; qty NUMERIC; rem NUMERIC;
BEGIN
  FOR i IN 1..13 LOOP
    item := ('33333333-0000-0000-0000-00000000000' || (1 + (i % 4)))::uuid;
    qty  := 2.5 + i;
    cost := CASE WHEN i IN (3, 7, 11) THEN NULL ELSE 28000 + i * 333 END;
    rem  := CASE WHEN i % 3 = 0 THEN 0 WHEN i % 3 = 1 THEN qty ELSE round(qty / 3, 3) END;
    INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity, reference_type, created_at)
      VALUES ('11111111-0000-0000-0000-000000000001', item, 'purchase', qty, 'manual',
              '2026-09-13 18:21:00+00'::timestamptz + i * interval '1 minute')
      RETURNING id INTO mid;
    INSERT INTO inventory.purchase_lots (tenant_id, inventory_item_id, movement_id, vendor_id, unit_cost_paise,
                                         quantity_received, quantity_remaining, received_at, created_at)
      VALUES ('11111111-0000-0000-0000-000000000001', item, mid,
              CASE WHEN i % 2 = 0 THEN '44444444-0000-0000-0000-000000000001'::uuid ELSE '44444444-0000-0000-0000-000000000002'::uuid END,
              cost, qty, rem, '2026-09-13 18:21:00+00'::timestamptz + i * interval '1 minute',
              '2026-09-13 18:21:00+00'::timestamptz + i * interval '1 minute');
  END LOOP;
  FOR i IN 1..11 LOOP
    INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity, reference_type, cogs_paise, created_at)
      VALUES ('11111111-0000-0000-0000-000000000001', ('33333333-0000-0000-0000-00000000000' || (1 + (i % 4)))::uuid,
              'wastage', -0.5, 'manual', CASE WHEN i <= 6 THEN 14000 + i ELSE NULL END,
              '2026-09-13 18:30:00+00'::timestamptz + i * interval '10 seconds');
  END LOOP;
  INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity, reference_type, cogs_paise, created_at)
    VALUES ('11111111-0000-0000-0000-000000000001', '33333333-0000-0000-0000-000000000001', 'correction', -0.25, 'manual', 7100,
            '2026-09-13 18:32:00+00');
  FOR i IN 1..7 LOOP
    INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity, reference_type, created_at)
      VALUES ('11111111-0000-0000-0000-000000000001', ('33333333-0000-0000-0000-00000000000' || (1 + (i % 4)))::uuid,
              'adjustment', -0.1, 'manual', '2026-09-13 18:33:00+00'::timestamptz + i * interval '1 second');
  END LOOP;
END $$;
