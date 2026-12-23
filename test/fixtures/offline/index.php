<?php
header("Cache-Control: public, max-age=0");
$now = microtime(true);
?>
<!doctype html>
<html lang="en" data-flux="offline-ready" data-flux-offline-scope="/test/fixtures/offline/" data-flux-offline-worker="/test/fixtures/offline/worker.php" data-flux-offline-archive="<?php echo isset($_COOKIE["flux-archive"]) ? "bundle.php" : "offline-bundle.json";?>" data-flux-offline-delay="50" data-flux-offline-refresh-delay="800" data-flux-offline-max-pages="5" data-flux-offline-updates="<?php echo isset($_COOKIE["flux-refresh"]) ? "refresh" : "next-visit";?>">
<head><meta charset="utf-8"><title>Offline test</title><script type="module" src="flux.php"></script><link rel="stylesheet" href="style.css"></head>
<body>
<main id="content" data-flux="update-link">
<h1>Offline homepage</h1>
<p id="ordinary"><?php echo $now;?></p>
<output id="likes" data-flux="refresh"><?php echo $now;?></output>
<output class="positional" data-flux="update refresh"><?php echo $now;?></output>
<input aria-label="Draft" id="draft" value="draft">
<a href="second.php" data-flux="link">Second page</a>
<a href="private.php">Private page</a>
</main>
</body>
</html>
