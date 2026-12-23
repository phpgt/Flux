<?php
header("Content-Type: application/json");
$entries = [];
foreach(["second.php" => "text/html", "flux.php" => "application/javascript", "style.css" => "text/css", "pixel.svg" => "image/svg+xml"] as $file => $type) {
	$body = $file === "flux.php" ? file_get_contents(__DIR__ . "/../../../dist/flux.js") : file_get_contents(__DIR__ . "/$file");
	$entries []= (object)["url" => "/test/fixtures/offline/$file", "body" => base64_encode($body), "contentType" => $type];
}
$entries []= (object)["url" => "/test/fixtures/offline/bundle-only.php", "body" => base64_encode("<!doctype html><html><head><title>Bundle only</title></head><body>Bundle only content</body></html>"), "contentType" => "text/html"];
echo json_encode((object)["version" => "fixture-1", "generatedAt" => floor(microtime(true) * 1000) - 1000, "entries" => $entries]);
