-- Allow the spotter to visit ALL joined groups every scan cycle.
-- The old cap (0-12) limited how many groups were visited per scan.
-- Now extra_groups = 200 means "visit every group" (the add-on reads
-- the owner's /groups/joins/ list and opens each one). Setting it to 0
-- still skips single groups entirely.

alter table public.fb_settings drop constraint if exists fb_settings_extra_groups_check;
alter table public.fb_settings add constraint fb_settings_extra_groups_check check (extra_groups between 0 and 200);
alter table public.fb_settings alter column extra_groups set default 200;
update public.fb_settings set extra_groups = 200, updated_at = now() where id = 1;
