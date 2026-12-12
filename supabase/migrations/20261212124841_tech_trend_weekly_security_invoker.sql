-- Run the view with the caller's rights, so the RLS on tech_trend_signals applies to it too.
alter view tech_trend_weekly set (security_invoker = true);
