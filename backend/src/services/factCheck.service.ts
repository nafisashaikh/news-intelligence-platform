/**
 * @module services/factCheck
 * @description Fact-checking pipeline for news articles.
 *
 * Strategy:
 *  1. Use source metadata (isTrusted, credibilityScore) as a prior
 *  2. Call AI to assess the factual accuracy of article claims
 *  3. Persist result on the Article document
 *
 * This service is designed for batch processing during ingestion
 * and can also be triggered on-demand per article.
 */

import Article from '../models/Article.model';
import Source from '../models/Source.model';
import { checkArticleFacts } from './ai.service';
import { createLogger } from '../utils/logger';

const log = createLogger('FactCheckService');

export interface FactCheckBatchResult {
  articleId:   string;
  status:      string;
  score:       number;
  durationMs:  number;
  error?:      string;
}

/**
 * Runs fact-checking on a single article and persists the result.
 */
export const factCheckArticle = async (articleId: string): Promise<FactCheckBatchResult> => {
  const start = Date.now();

  const article = await Article.findById(articleId)
    .select('title description content source aiAnalysis.credibilityScore factCheck')
    .lean();

  if (!article) {
    return { articleId, status: 'error', score: 50, durationMs: Date.now() - start, error: 'Article not found' };
  }

  // Skip if already checked recently (within 24h)
  if (article.factCheck?.checkedAt) {
    const ageHours = (Date.now() - new Date(article.factCheck.checkedAt).getTime()) / 3_600_000;
    if (ageHours < 24) {
      return {
        articleId,
        status: article.factCheck.status,
        score: article.factCheck.score,
        durationMs: Date.now() - start,
      };
    }
  }

  // Look up source credibility from Source registry, fall back to article's stored credibilityScore
  const sourceName = article.source?.name ?? 'Unknown Source';
  let sourceCredibilityScore = article.aiAnalysis?.credibilityScore ?? 50;

  try {
    const sourceDoc = await Source.findOne({ name: sourceName }).select('credibilityScore isTrusted').lean();
    if (sourceDoc) {
      // Trusted sources get a bonus; use the higher of both signals
      const bonus = sourceDoc.isTrusted ? 10 : 0;
      sourceCredibilityScore = Math.min(100, Math.max(sourceDoc.credibilityScore + bonus, sourceCredibilityScore));
    }
  } catch {
    // Non-fatal; continue with article's credibility score
  }

  try {
    const result = await checkArticleFacts(
      article.title ?? '',
      article.description ?? '',
      article.content ?? '',
      sourceName,
      sourceCredibilityScore
    );

    await Article.findByIdAndUpdate(articleId, {
      factCheck: {
        status:      result.status,
        score:       result.score,
        explanation: result.explanation,
        checkedAt:   new Date(),
      },
    }, { runValidators: false });

    log.debug(`Fact-check [${result.status}/${result.score}]: ${(article.title ?? '').substring(0, 60)}`);

    return { articleId, status: result.status, score: result.score, durationMs: Date.now() - start };
  } catch (err) {
    const msg = (err as Error).message;
    log.warn(`Fact-check failed for ${articleId}: ${msg}`);
    return { articleId, status: 'pending', score: 50, durationMs: Date.now() - start, error: msg };
  }
};

/**
 * Batch fact-checks recent articles that haven't been checked yet.
 * Designed to run as part of the AI analysis cron job.
 */
export const batchFactCheckArticles = async (limit = 20, concurrency = 2): Promise<FactCheckBatchResult[]> => {
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const articles = await Article.find({
    $or: [
      { 'factCheck.checkedAt': { $exists: false } },
      { 'factCheck.checkedAt': { $lt: twentyFourHoursAgo } },
    ],
    status: 'published',
  })
    .sort({ publishedAt: -1 })
    .limit(limit)
    .select('_id')
    .lean();

  if (articles.length === 0) return [];

  log.info(`Batch fact-checking ${articles.length} articles (concurrency: ${concurrency})`);

  const results: FactCheckBatchResult[] = [];
  const queue = articles.map((a) => a._id.toString());

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id) break;
      const result = await factCheckArticle(id);
      results.push(result);
      if (queue.length > 0) await new Promise<void>((r) => setTimeout(r, 300));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));

  const verified  = results.filter((r) => r.status === 'verified').length;
  const mixed     = results.filter((r) => r.status === 'mixed').length;
  const unverified = results.filter((r) => r.status === 'unverified').length;
  const failed    = results.filter((r) => r.error).length;

  log.info(`Batch fact-check done: verified=${verified} mixed=${mixed} unverified=${unverified} failed=${failed}`);
  return results;
};
