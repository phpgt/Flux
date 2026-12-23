<?php
header("Content-Type: application/javascript");
header("Cache-Control: no-store");
readfile(__DIR__ . "/../../../dist/flux-sw.js");
