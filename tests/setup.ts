// Tests fake the converter BookDrop uses by default, so a developer's shell setting must not swap it.
delete process.env.KINDLE_CONVERTER;
delete process.env.KEPUB_CONVERTER;
delete process.env.KEPUB_CONCURRENCY;
