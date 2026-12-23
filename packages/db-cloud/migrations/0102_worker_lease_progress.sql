-- How far the leased attempt has got, as its worker last measured it (#843).
ALTER TABLE worker_leases ADD COLUMN progress jsonb;
