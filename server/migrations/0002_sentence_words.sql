-- Word segments, English glosses and hanja of a sentence, for the tap/hover popup on the listening card.
-- JSON {"segs":[[a,b,"lemma"],...],"glosses":{"lemma":{"en":"...","hanja":[...]}}}; NULL on older rows.
ALTER TABLE sentences ADD COLUMN words TEXT;
