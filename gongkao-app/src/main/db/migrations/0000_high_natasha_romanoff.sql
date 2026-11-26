CREATE TABLE `ai_analyses` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`input_snapshot` text,
	`output_markdown` text NOT NULL,
	`model_used` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ai_analyses_created_idx` ON `ai_analyses` (`created_at`);--> statement-breakpoint
CREATE TABLE `answer_records` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`question_id` text NOT NULL,
	`user_answer` text,
	`is_correct` integer,
	`time_spent_seconds` integer DEFAULT 0 NOT NULL,
	`error_reason_tag` text,
	`marked_uncertain` integer DEFAULT false NOT NULL,
	`marked_favorite` integer DEFAULT false NOT NULL,
	`redo_count` integer DEFAULT 0 NOT NULL,
	`last_redo_at` integer,
	`answered_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `practice_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `answer_records_session_question_uq` ON `answer_records` (`session_id`,`question_id`);--> statement-breakpoint
CREATE INDEX `answer_records_session_idx` ON `answer_records` (`session_id`);--> statement-breakpoint
CREATE INDEX `answer_records_question_correct_idx` ON `answer_records` (`question_id`,`is_correct`);--> statement-breakpoint
CREATE INDEX `answer_records_answered_at_idx` ON `answer_records` (`answered_at`);--> statement-breakpoint
CREATE INDEX `answer_records_error_reason_idx` ON `answer_records` (`is_correct`,`error_reason_tag`);--> statement-breakpoint
CREATE INDEX `answer_records_favorite_idx` ON `answer_records` (`marked_favorite`);--> statement-breakpoint
CREATE TABLE `app_kv` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `essay_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`question_id` text NOT NULL,
	`draft_content` text DEFAULT '' NOT NULL,
	`ai_feedback` text,
	`self_assessment_score` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `essay_drafts_question_time_idx` ON `essay_drafts` (`question_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`title` text DEFAULT '' NOT NULL,
	`content_markdown` text DEFAULT '' NOT NULL,
	`content_json` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `notes_target_idx` ON `notes` (`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `notes_updated_idx` ON `notes` (`updated_at`);--> statement-breakpoint
CREATE TABLE `practice_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`paper_config` text,
	`question_ids` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`total_questions` integer DEFAULT 0 NOT NULL,
	`answered_count` integer DEFAULT 0 NOT NULL,
	`correct_count` integer DEFAULT 0 NOT NULL,
	`total_time_seconds` integer DEFAULT 0 NOT NULL,
	`duration_seconds` integer
);
--> statement-breakpoint
CREATE INDEX `practice_sessions_started_idx` ON `practice_sessions` (`started_at`);--> statement-breakpoint
CREATE TABLE `question_tags` (
	`question_id` text NOT NULL,
	`tag_id` text NOT NULL,
	PRIMARY KEY(`question_id`, `tag_id`),
	FOREIGN KEY (`question_id`) REFERENCES `questions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `question_tags_tag_idx` ON `question_tags` (`tag_id`);--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`stem` text NOT NULL,
	`options` text,
	`correct_answer` text NOT NULL,
	`explanation` text DEFAULT '' NOT NULL,
	`module` text NOT NULL,
	`sub_module` text DEFAULT '' NOT NULL,
	`difficulty` integer DEFAULT 3 NOT NULL,
	`source` text DEFAULT '' NOT NULL,
	`year` integer,
	`cognitive_level` text,
	`material` text,
	`group_id` text,
	`fingerprint` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `questions_fingerprint_uq` ON `questions` (`fingerprint`);--> statement-breakpoint
CREATE INDEX `questions_module_sub_diff_idx` ON `questions` (`module`,`sub_module`,`difficulty`);--> statement-breakpoint
CREATE INDEX `questions_source_idx` ON `questions` (`source`);--> statement-breakpoint
CREATE INDEX `questions_year_idx` ON `questions` (`year`);--> statement-breakpoint
CREATE INDEX `questions_group_idx` ON `questions` (`group_id`);--> statement-breakpoint
CREATE INDEX `questions_created_idx` ON `questions` (`created_at`);--> statement-breakpoint
CREATE TABLE `special_drills` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`target_module` text,
	`target_tags` text DEFAULT '[]' NOT NULL,
	`question_ids` text DEFAULT '[]' NOT NULL,
	`generated_by` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `special_drills_created_idx` ON `special_drills` (`created_at`);--> statement-breakpoint
CREATE TABLE `tags` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`category` text DEFAULT 'custom' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tags_name_uq` ON `tags` (`name`);