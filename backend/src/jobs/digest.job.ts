/**
 * @module jobs/digest.job
 * @description Personalized AI email digest delivery job.
 *
 * Pipeline per run:
 *  1. Find all active users who opted in to daily/weekly digest
 *  2. Filter by schedule: daily users always run; weekly users only on Monday
 *  3. For each user, query recent articles matching their categories + digest tags
 *  4. Generate a personalized AI briefing in the user's preferred locale
 *  5. Send digest email via email service
 *
 * Schedule: daily at 07:00 UTC (configurable via DIGEST_CRON)
 * Timeout:  10 minutes
 */

import User from '../models/User.model';
import Article from '../models/Article.model';
import { generateBriefing } from '../services/ai.service';
import { sendDigestEmail, DigestArticle } from '../services/email.service';
import { createLogger } from '../utils/logger';
import { env } from '../config/env';
import type { JobResult } from './scheduler';

const log = createLogger('DigestJob');

export const digestHandler = async (): Promise<JobResult> => {
  if (!env.ENABLE_EMAIL) {
    log.info('Email delivery disabled (ENABLE_EMAIL=false) — skipping digest job');
    return { skipped: 1, errors: [] };
  }

  const now = new Date();
  const isMonday = now.getUTCDay() === 1;

  // Find opted-in active users
  const users = await User.find({
    isActive: true,
    'preferences.emailDigest': { $in: ['daily', 'weekly'] },
    email: { $exists: true, $ne: '' },
  }).select('name email preferences').lean();

  log.info(`Digest job: ${users.length} eligible user(s) (Monday: ${isMonday})`);

  let sent = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const user of users) {
    const frequency = user.preferences?.emailDigest ?? 'weekly';

    // Weekly users only run on Mondays
    if (frequency === 'weekly' && !isMonday) {
      skipped++;
      continue;
    }

    try {
      const articles = await fetchPersonalizedArticles(user.preferences);

      if (articles.length === 0) {
        log.debug(`No articles for user ${user._id.toString()} — skipping`);
        skipped++;
        continue;
      }

      // Generate AI briefing in user's locale
      const locale = user.preferences?.locale ?? 'en-US';
      const briefingArticles = articles.map((a) => ({
        title:       a.title ?? '',
        description: a.description ?? '',
        category:    undefined as string | undefined,
      }));

      const briefing = await generateBriefing(briefingArticles, locale);

      const digestArticles: DigestArticle[] = articles.map((a) => ({
        title:       a.title ?? 'Untitled',
        source:      a.source?.name ?? 'Unknown',
        summary:     a.aiAnalysis?.summary,
        url:         a.url ?? '#',
        publishedAt: a.publishedAt ?? new Date(),
      }));

      const ok = await sendDigestEmail({
        to:        user.email,
        name:      user.name,
        briefing,
        articles:  digestArticles,
        frequency,
        locale,
      });

      if (ok) sent++;
      else skipped++;
    } catch (err) {
      const msg = `Digest failed for ${user._id.toString()}: ${(err as Error).message}`;
      errors.push(msg);
      log.error(msg);
    }

    // Throttle: avoid overwhelming SMTP with burst sends
    await new Promise<void>((r) => setTimeout(r, 200));
  }

  log.info(`Digest job complete: sent=${sent} skipped=${skipped} errors=${errors.length}`);
  return { sent, skipped, errors } as JobResult;
};

// ─── Article fetcher ──────────────────────────────────────────────────────────
const fetchPersonalizedArticles = async (
  preferences: {
    categories?: string[];
    digestTags?: string[];
    language?: string;
  } | undefined
): Promise<Array<{
  title?: string;
  description?: string;
  url?: string;
  publishedAt?: Date;
  source?: { name?: string };
  aiAnalysis?: { summary?: string };
}>> => {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const query: Record<string, unknown> = {
    status: 'published',
    publishedAt: { $gte: oneWeekAgo },
  };

  // Language filter
  if (preferences?.language && preferences.language !== 'en') {
    query.language = preferences.language;
  }

  // Tags filter from digestTags
  const tags = preferences?.digestTags ?? [];
  if (tags.length > 0) {
    query.tags = { $in: tags };
  }

  // Fallback: no tag filter but still filter by recency
  const articles = await Article.find(query)
    .sort({ publishedAt: -1, 'engagement.views': -1 })
    .limit(15)
    .select('title description url publishedAt source.name aiAnalysis.summary language')
    .lean();

  // If tag-filtered results are sparse, pad with general recent articles
  if (articles.length < 5 && tags.length > 0) {
    const fallback = await Article.find({
      status: 'published',
      publishedAt: { $gte: oneDayAgo },
    })
      .sort({ publishedAt: -1 })
      .limit(15)
      .select('title description url publishedAt source.name aiAnalysis.summary')
      .lean();

    const existingIds = new Set(articles.map((a) => a._id.toString()));
    for (const a of fallback) {
      if (!existingIds.has(a._id.toString())) {
        articles.push(a);
        if (articles.length >= 15) break;
      }
    }
  }

  return articles;
};
