-- Master data. The document does not list the real values - REPLACE these with your own
-- (or edit the tables directly; they are ordinary rows).
INSERT INTO ec.departments(code,name) VALUES
  ('SN','Sanitation'),('TR','Transport'),('EN','Engineering'),('HL','Health');

INSERT INTO ec.lookups(type,code,label) VALUES
  ('CLASSIF1','WORKS','Works'),('CLASSIF1','SERVICES','Services'),('CLASSIF1','SUPPLY','Supply'),
  ('CLASSIF2','REVENUE','Revenue'),('CLASSIF2','CAPITAL','Capital'),
  ('CATEGORY','A','Category A'),('CATEGORY','B','Category B'),('CATEGORY','C','Category C'),
  ('AWARD_HISTORY','NEW','New'),('AWARD_HISTORY','REPEAT','Repeat'),('AWARD_HISTORY','EXTENSION','Extension');
