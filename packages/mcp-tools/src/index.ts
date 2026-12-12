import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { JoboardClient, ApplicationStatus, ApplicationUpdate } from '@joboard/db';

const APPLICATION_STATUSES = [
  'wishlist',
  'applied',
  'in_progress',
  'offer',
  'rejected',
  'ghosted',
] as const satisfies readonly ApplicationStatus[];

const AGENT_RUN_STAGES = ['think', 'search', 'match', 'apply', 'update_status', 'sync'] as const;
const AGENT_RUN_STATUSES = ['running', 'success', 'error'] as const;
const JOB_POSTING_STATUSES = ['new', 'reviewed', 'matched', 'applied', 'skipped'] as const;

// Stored links are rendered as <a href>, so schemes like javascript: and data: are refused.
const webUrl = z.url({ protocol: /^https?$/ });
const contactUrl = z.url({ protocol: /^(https?|mailto|tel)$/ });

// Mirrors ResumeDocument in @joboard/db — kept as a literal zod shape (rather
// than z.custom<ResumeDocument>()) so the MCP tool's inputSchema is a real,
// introspectable JSON Schema the calling agent can see.
const resumeDocumentSchema = z.object({
  name: z.string().min(1),
  contact: z.array(z.object({ label: z.string(), value: z.string(), href: contactUrl.optional() })),
  skills: z.array(z.object({ category: z.string(), items: z.array(z.string()) })),
  experience: z.array(
    z.object({
      role: z.string(),
      company: z.string(),
      dates: z.string(),
      bullets: z.array(z.string()),
    })
  ),
  projects: z.array(z.object({ title: z.string(), link: webUrl.optional(), description: z.string() })),
  education: z.array(z.object({ dates: z.string(), institution: z.string(), detail: z.string() })),
});

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

/**
 * Builds a fresh McpServer wired to the given Supabase client, registering
 * every tool the agentic loop and the dashboard's manual tooling need.
 * Shared between the local stdio server (apps/mcp-server) and the
 * network-reachable HTTP endpoint (apps/web's /api/mcp route) so both
 * transports expose exactly the same tool set with no duplicated logic.
 */
export function createMcpServer(db: JoboardClient): McpServer {
  const server = new McpServer({ name: 'joboard-mcp', version: '0.1.0' });

  server.registerTool(
    'list_applications',
    {
      title: 'List job applications',
      description:
        'List tracked job applications, newest first, optionally filtered by status. Page with offset: ' +
        'fewer rows than limit means the last page.',
      inputSchema: {
        status: z.enum(APPLICATION_STATUSES).optional(),
        limit: z.number().int().positive().max(200).default(50),
        offset: z.number().int().min(0).default(0),
      },
    },
    async ({ status, limit, offset }) => {
      let query = db
        .from('applications')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id')
        .range(offset, offset + limit - 1);
      if (status) query = query.eq('status', status);
      const { data, error } = await query;
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'get_application',
    {
      title: 'Get a job application',
      description: 'Get a single application by id, including its status/event timeline.',
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => {
      const [{ data: application, error: appError }, { data: events, error: eventsError }] = await Promise.all([
        db.from('applications').select('*').eq('id', id).single(),
        db.from('application_events').select('*').eq('application_id', id).order('created_at', { ascending: false }),
      ]);
      if (appError) return errorResult(appError.message);
      if (eventsError) return errorResult(eventsError.message);
      return jsonResult({ application, events });
    }
  );

  server.registerTool(
    'create_application',
    {
      title: 'Create a job application',
      description:
        'Track a new job application (or wishlist entry). Also writes the initial application_events row.',
      inputSchema: {
        company: z.string().min(1),
        position: z.string().min(1),
        job_url: webUrl.optional(),
        source: z.string().optional(),
        location: z.string().optional(),
        remote_type: z.enum(['onsite', 'hybrid', 'remote']).optional(),
        salary_min: z.number().int().optional(),
        salary_max: z.number().int().optional(),
        status: z.enum(APPLICATION_STATUSES).default('wishlist'),
        match_score: z.number().min(0).max(100).optional(),
        tech_stack: z.array(z.string()).default([]),
        resume_version: z.string().optional(),
        notes: z.string().optional(),
      },
    },
    async (input) => {
      // Same rule as the dashboard's createApplication: anything past wishlist has been applied to now.
      const applied_at = input.status !== 'wishlist' ? new Date().toISOString() : null;
      const { data, error } = await db.from('applications').insert({ ...input, applied_at }).select('*').single();
      if (error) return errorResult(error.message);

      await db.from('application_events').insert({
        application_id: data.id,
        event_type: 'status_change',
        to_status: data.status,
        detail: 'Application created',
      });

      return jsonResult(data);
    }
  );

  server.registerTool(
    'update_application_status',
    {
      title: 'Update a job application status',
      description:
        'Move an application to a new status and append a status_change event to its timeline.',
      inputSchema: {
        id: z.string().uuid(),
        status: z.enum(APPLICATION_STATUSES),
        note: z.string().optional(),
      },
    },
    async ({ id, status, note }) => {
      const { data: current, error: currentError } = await db
        .from('applications')
        .select('status, applied_at')
        .eq('id', id)
        .single();
      if (currentError) return errorResult(currentError.message);

      // Same rule as the dashboard's updateApplicationStatus: the first move past wishlist is the
      // application date. (It used to be skipped whenever a note came along, which agents always send.)
      const patch: ApplicationUpdate = { status };
      if (status !== 'wishlist' && !current.applied_at) patch.applied_at = new Date().toISOString();

      const { data, error } = await db.from('applications').update(patch).eq('id', id).select('*').single();
      if (error) return errorResult(error.message);

      await db.from('application_events').insert({
        application_id: id,
        event_type: 'status_change',
        from_status: current.status,
        to_status: status,
        detail: note ?? null,
      });

      return jsonResult(data);
    }
  );

  server.registerTool(
    'list_job_postings',
    {
      title: 'List discovered job postings',
      description:
        'List job_postings, optionally filtered by status. Use this during the search stage to check whether a candidate posting (by url or company+title) has already been logged, before calling log_job_posting again.',
      inputSchema: {
        status: z.enum(JOB_POSTING_STATUSES).optional(),
        limit: z.number().int().positive().max(200).default(100),
      },
    },
    async ({ status, limit }) => {
      let query = db.from('job_postings').select('*').order('discovered_at', { ascending: false }).limit(limit);
      if (status) query = query.eq('status', status);
      const { data, error } = await query;
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'log_job_posting',
    {
      title: 'Log a discovered job posting',
      description:
        "Record a job posting found during the agent's search stage, before deciding whether to apply.",
      inputSchema: {
        title: z.string().min(1),
        company: z.string().min(1),
        url: webUrl.optional(),
        description: z.string().optional(),
        tech_stack: z.array(z.string()).default([]),
        source: z.string().optional(),
        match_score: z.number().min(0).max(100).optional(),
        status: z.enum(JOB_POSTING_STATUSES).default('new'),
      },
    },
    async (input) => {
      const { data, error } = await db.from('job_postings').insert(input).select('*').single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'update_job_posting',
    {
      title: 'Update a job posting',
      description:
        'Update match_score and/or status on an already-logged job_postings row (match stage, after scoring). ' +
        'Use this to promote a posting to status="matched" once it clears the apply threshold — ' +
        'convert_posting_to_application is a separate, human-triggered step for actually tracking it as an application.',
      inputSchema: {
        posting_id: z.string().uuid(),
        match_score: z.number().min(0).max(100).optional(),
        status: z.enum(JOB_POSTING_STATUSES).optional(),
      },
    },
    async ({ posting_id, match_score, status }) => {
      if (match_score === undefined && status === undefined) {
        return errorResult('Provide at least one of match_score or status to update.');
      }
      const patch: { match_score?: number; status?: (typeof JOB_POSTING_STATUSES)[number] } = {};
      if (match_score !== undefined) patch.match_score = match_score;
      if (status !== undefined) patch.status = status;

      const { data, error } = await db.from('job_postings').update(patch).eq('id', posting_id).select('*').single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'convert_posting_to_application',
    {
      title: 'Convert a discovered posting into a tracked application',
      description: 'Create an application from a job_postings row and link the two records.',
      inputSchema: {
        posting_id: z.string().uuid(),
        status: z.enum(APPLICATION_STATUSES).default('applied'),
        resume_version: z.string().optional(),
        notes: z.string().optional(),
      },
    },
    async ({ posting_id, status, resume_version, notes }) => {
      const { data: posting, error: postingError } = await db
        .from('job_postings')
        .select('*')
        .eq('id', posting_id)
        .single();
      if (postingError) return errorResult(postingError.message);

      const { data: application, error: appError } = await db
        .from('applications')
        .insert({
          company: posting.company,
          position: posting.title,
          job_url: posting.url,
          source: posting.source,
          tech_stack: posting.tech_stack,
          match_score: posting.match_score,
          status,
          resume_version,
          notes,
          applied_at: status === 'applied' ? new Date().toISOString() : null,
        })
        .select('*')
        .single();
      if (appError) return errorResult(appError.message);

      await db.from('application_events').insert({
        application_id: application.id,
        event_type: 'status_change',
        to_status: application.status,
        detail: `Converted from job posting ${posting_id}`,
      });

      const { error: updateError } = await db
        .from('job_postings')
        .update({ status: 'applied', application_id: application.id })
        .eq('id', posting_id);
      if (updateError) return errorResult(updateError.message);

      return jsonResult(application);
    }
  );

  server.registerTool(
    'record_tech_signals',
    {
      title: 'Record technology demand signals',
      description:
        'Bulk-log technology mentions observed while parsing a job description, for the /trends dashboard page.',
      inputSchema: {
        tech_names: z.array(z.string().min(1)).min(1),
        source: z.string().optional(),
        weight: z.number().positive().default(1),
      },
    },
    async ({ tech_names, source, weight }) => {
      const rows = tech_names.map((tech_name) => ({ tech_name, source, weight }));
      const { data, error } = await db.from('tech_trend_signals').insert(rows).select('*');
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'log_agent_run',
    {
      title: 'Log an agentic-loop run',
      description:
        'Record one iteration of the agentic loop (think/search/match/apply/update_status/sync) for the /agent dashboard page.',
      inputSchema: {
        stage: z.enum(AGENT_RUN_STAGES),
        summary: z.string().optional(),
        detail: z.record(z.string(), z.unknown()).default({}),
        status: z.enum(AGENT_RUN_STATUSES).default('running'),
        finished: z.boolean().default(false),
      },
    },
    async ({ stage, summary, detail, status, finished }) => {
      const { data, error } = await db
        .from('agent_runs')
        .insert({
          stage,
          summary,
          detail,
          status,
          finished_at: finished ? new Date().toISOString() : null,
        })
        .select('*')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'update_profile_skills',
    {
      title: 'Update profile skills',
      description: 'Upsert the user current skill set, used for the /trends gap analysis.',
      inputSchema: {
        skills: z
          .array(
            z.object({
              skill_name: z.string().min(1),
              proficiency: z.number().int().min(1).max(5).optional(),
            })
          )
          .min(1),
      },
    },
    async ({ skills }) => {
      const { data, error } = await db
        .from('profile_skills')
        .upsert(skills, { onConflict: 'skill_name' })
        .select('*');
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'get_profile_resume',
    {
      title: 'Get the current resume',
      description:
        'Get the most recent full resume text. The think and match stages use this (not profile_skills, which is too thin) to generate search keywords and score job fit.',
      inputSchema: {},
    },
    async () => {
      const { data, error } = await db
        .from('profile_resume')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return errorResult(error.message);
      if (!data) return errorResult('No resume on file yet — call update_profile_resume first.');
      return jsonResult(data);
    }
  );

  server.registerTool(
    'get_search_keywords',
    {
      title: 'Get the cached search keywords for the current resume',
      description:
        'Returns the most recent resume\'s id and the search keywords cached on it (null when none were generated yet ' +
        'for this resume version), without the resume text. The discover workflow calls this first so it only re-reads ' +
        'the resume and regenerates keywords when the cache is empty or stale.',
      inputSchema: {},
    },
    async () => {
      const { data, error } = await db
        .from('profile_resume')
        .select('id, search_keywords, search_keywords_at')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) return errorResult(error.message);
      if (!data) return errorResult('No resume on file yet — call update_profile_resume first.');
      return jsonResult({
        resume_id: data.id,
        keywords: data.search_keywords,
        generated_at: data.search_keywords_at,
      });
    }
  );

  server.registerTool(
    'save_search_keywords',
    {
      title: 'Cache search keywords on a resume version',
      description:
        'Store the structured search keywords generated from a resume on that resume row, so later runs can reuse them.',
      inputSchema: {
        resume_id: z.string().uuid(),
        keywords: z.object({
          version: z.number().int(),
          keywords: z.array(z.string().min(1)).min(1),
        }),
      },
    },
    async ({ resume_id, keywords }) => {
      const { data, error } = await db
        .from('profile_resume')
        .update({ search_keywords: keywords, search_keywords_at: new Date().toISOString() })
        .eq('id', resume_id)
        .select('id, search_keywords, search_keywords_at')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'get_search_preferences',
    {
      title: 'Get the job-search preferences',
      description:
        'Returns where to search (location_tiers: ordered tiers of place terms, earlier tiers preferred; country: the ' +
        'country the search engine biases towards; site_domains: job boards searched directly) and how recent a ' +
        'posting must be (posted_within_days). The discover workflow reads this on every run.',
      inputSchema: {},
    },
    async () => {
      const { data, error } = await db.from('search_preferences').select('*').maybeSingle();
      if (error) return errorResult(error.message);
      if (!data) return errorResult('No search_preferences row — the 0007 migration seeds one.');
      return jsonResult(data);
    }
  );

  server.registerTool(
    'get_applicant_profile',
    {
      title: 'Get the applicant profile',
      description:
        'Returns facts about the user (work rights, availability, salary expectations, preferences) and ' +
        'confirmed_fields, the list of fact keys the user has explicitly confirmed. Only confirmed fields are ' +
        'reliable; anything else is a draft, and an unknown must not be treated as false. Read-only.',
      inputSchema: {},
    },
    async () => {
      const { data, error } = await db
        .from('applicant_profile')
        .select('facts, confirmed_fields, resume_id, updated_at')
        .maybeSingle();
      if (error) return errorResult(error.message);
      if (!data) return errorResult('No applicant_profile row yet — the user has not filled one in.');
      return jsonResult(data);
    }
  );

  server.registerTool(
    'confirm_applicant_facts',
    {
      title: 'Save facts the user has confirmed',
      description:
        'Merge facts the user stated themselves into the applicant profile and mark them confirmed, for example ' +
        'answers the user gave to application questions. Existing facts with other keys are kept. Only call this ' +
        'with values the user provided; never with inferred or guessed values.',
      inputSchema: {
        facts: z.record(z.string().min(1), z.unknown()),
      },
    },
    async ({ facts }) => {
      const { data: current, error: readError } = await db
        .from('applicant_profile')
        .select('facts, confirmed_fields')
        .maybeSingle();
      if (readError) return errorResult(readError.message);
      const confirmed = new Set([...(current?.confirmed_fields ?? []), ...Object.keys(facts)]);
      const { data, error } = await db
        .from('applicant_profile')
        .upsert({ id: true, facts: { ...(current?.facts ?? {}), ...facts }, confirmed_fields: [...confirmed] })
        .select('facts, confirmed_fields, updated_at')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'update_search_preferences',
    {
      title: 'Update the job-search preferences',
      description: 'Change where to search, which job boards to search directly, and how many days back to look.',
      inputSchema: {
        location_tiers: z.array(z.array(z.string().min(1)).min(1)).min(1).optional(),
        posted_within_days: z.number().int().min(1).max(365).optional(),
        country: z.string().min(1).optional(),
        site_domains: z.array(z.string().min(1)).optional(),
      },
    },
    async ({ location_tiers, posted_within_days, country, site_domains }) => {
      if (
        location_tiers === undefined &&
        posted_within_days === undefined &&
        country === undefined &&
        site_domains === undefined
      ) {
        return errorResult('Provide at least one of location_tiers, posted_within_days, country or site_domains.');
      }
      const { data, error } = await db
        .from('search_preferences')
        .update({
          ...(location_tiers !== undefined ? { location_tiers } : {}),
          ...(posted_within_days !== undefined ? { posted_within_days } : {}),
          ...(country !== undefined ? { country } : {}),
          ...(site_domains !== undefined ? { site_domains } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', true)
        .select('*')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'update_profile_resume',
    {
      title: 'Update the current resume',
      description:
        'Store a new version of the full resume text. Inserts a new row (history is kept) rather than overwriting — get_profile_resume always returns the most recent one.',
      inputSchema: {
        full_text: z.string().min(1),
        source_filename: z.string().optional(),
        structured: resumeDocumentSchema.optional(),
      },
    },
    async ({ full_text, source_filename, structured }) => {
      const { data, error } = await db
        .from('profile_resume')
        .insert({ full_text, source_filename, structured: structured ?? null })
        .select('*')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  server.registerTool(
    'record_resume_tailoring',
    {
      title: 'Record a tailored resume for a job posting',
      description:
        'Store a JD-tailored resume draft against a job_postings row (match stage, when match_score is below the apply threshold), in the same structured shape as the canonical resume so it renders through the same template. tailored_resume must only reword/reorder/re-emphasize real experience from the resume on file — never invent skills, employers, projects, or metrics that are not there.',
      inputSchema: {
        posting_id: z.string().uuid(),
        tailored_resume: resumeDocumentSchema,
        tailored_match_score: z.number().min(0).max(100),
      },
    },
    async ({ posting_id, tailored_resume, tailored_match_score }) => {
      const { data, error } = await db
        .from('job_postings')
        .update({
          tailored_resume,
          tailored_match_score,
          resume_tailored_at: new Date().toISOString(),
        })
        .eq('id', posting_id)
        .select('*')
        .single();
      if (error) return errorResult(error.message);
      return jsonResult(data);
    }
  );

  return server;
}
