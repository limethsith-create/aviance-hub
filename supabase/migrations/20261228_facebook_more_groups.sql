-- Facebook: look at every group, not only the loud ones.
--
-- The add-on used to learn which groups exist from the combined feed alone, and
-- opened 2 of them directly each scan. A group that had not posted lately was
-- therefore never known about and never looked at. It now reads the owner's own
-- list at /groups/joins/ every six hours, so every group he is in is known, and
-- it opens 8 of them a scan, always the ones looked at longest ago.
--
-- With ~40 groups, 8 a scan and a scan every 30 minutes, each group gets a
-- direct look about every 2.5 hours, on top of the combined feed, which already
-- carries recent posts from all of them.
--
-- The ceiling is 12, not 40, on purpose: 40 page loads back to back, 48 times a
-- day, is what gets a Facebook profile flagged, and losing the profile loses
-- the groups with it.

alter table public.fb_settings drop constraint if exists fb_settings_extra_groups_check;
alter table public.fb_settings add constraint fb_settings_extra_groups_check check (extra_groups between 0 and 12);
alter table public.fb_settings alter column extra_groups set default 8;
update public.fb_settings set extra_groups = 8, updated_at = now() where id = 1 and extra_groups < 8;
