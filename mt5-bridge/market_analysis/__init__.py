"""Offline market context primitives. No MT5 import and no execution path."""
from .context import ContextBuilder, build
from .privacy import compact_market_context
from .quality import InvalidData
from .replay import replay
from .setups import KINDS, detect

__all__ = ['ContextBuilder', 'InvalidData', 'build', 'compact_market_context', 'replay', 'KINDS', 'detect']
