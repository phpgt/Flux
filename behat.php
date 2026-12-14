<?php

use Behat\Config\Config;
use Behat\Config\Extension;
use Behat\Config\Profile;
use Behat\Config\Suite;
use Behat\MinkExtension\ServiceContainer\MinkExtension;
use DMore\ChromeExtension\Behat\ServiceContainer\ChromeExtension;

return (new Config())->withProfile(
	(new Profile("default"))
		->withSuite((new Suite("default"))
			->withPaths("%paths.base%/test/behat")
			->withContexts(FeatureContext::class, CssPropertiesContext::class))
		->withExtension(new Extension(ChromeExtension::class))
		->withExtension(new Extension(MinkExtension::class, [
			"base_url" => "%env(BEHAT_BASE_URL)%",
			"default_session" => "chrome",
			"javascript_session" => "chrome",
			"browser_name" => "chrome",
			"sessions" => ["chrome" => ["chrome" => [
				"api_url" => "%env(BEHAT_CHROME_API_URL)%",
				"dom_wait_timeout" => 5000,
			]]],
		])),
);
