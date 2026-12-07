def register(ctx):
	from .completion_hooks import register_completion_hooks
	from .shared_modules import load_limits_module

	register_completion_hooks(ctx)
	load_limits_module().register_limits_sampler(ctx)
