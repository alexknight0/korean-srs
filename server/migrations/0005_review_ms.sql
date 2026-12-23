-- Time the user took to answer (ms from showing the card to answering). NULL for older rows and clients that do not send it.
ALTER TABLE reviews ADD COLUMN ms INTEGER;
